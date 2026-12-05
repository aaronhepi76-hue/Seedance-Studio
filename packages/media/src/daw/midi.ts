import type { DAWBinaryExport, DAWExportInput } from './dawproject.js';

export interface ParsedMidiEvent {
  tick: number;
  metaType?: number;
  text?: string;
  tempoMicros?: number;
  smpte?: { fps: number; hours: number; minutes: number; seconds: number; frames: number };
}

export interface ParsedMidiTrack {
  name?: string;
  events: ParsedMidiEvent[];
  hasEndOfTrack: boolean;
}

export interface ParsedMidiFile {
  format: number;
  numTracks: number;
  division: number;
  tempoBpm?: number;
  tempoMicros?: number;
  smpteFps?: number;
  markers: Array<{ tick: number; text: string }>;
  textCues: Array<{ tick: number; text: string }>;
  tracks: ParsedMidiTrack[];
}

/**
 * Encodes a non-negative integer into MIDI Variable-Length Quantity (VLQ) bytes.
 */
export function encodeVlq(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0x0fffffff) {
    throw new Error(`MIDI VLQ value out of range [0, 0x0FFFFFFF]: ${value}`);
  }
  const bytes: number[] = [value & 0x7f];
  let rem = value >>> 7;
  while (rem > 0) {
    bytes.unshift((rem & 0x7f) | 0x80);
    rem >>>= 7;
  }
  return Uint8Array.from(bytes);
}

/**
 * Decodes a MIDI Variable-Length Quantity (VLQ) starting at offset.
 */
export function decodeVlq(
  buf: Uint8Array,
  offset: number
): { value: number; nextOffset: number } {
  let value = 0;
  let pos = offset;
  for (let i = 0; i < 4; i++) {
    if (pos >= buf.length) {
      throw new Error(`Truncated MIDI VLQ at offset ${offset}`);
    }
    const byte = buf[pos++]!;
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: pos };
    }
  }
  throw new Error(`MIDI VLQ exceeded 4 bytes at offset ${offset}`);
}

interface RawTrackEvent {
  tick: number;
  order: number;
  payload: Buffer;
}

function buildMetaEvent(metaType: number, data: Buffer | Uint8Array): Buffer {
  const lenVlq = encodeVlq(data.length);
  return Buffer.concat([Buffer.from([0xff, metaType]), Buffer.from(lenVlq), Buffer.from(data)]);
}

function buildTrackChunk(events: readonly RawTrackEvent[]): Buffer {
  const sorted = [...events].sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.order - b.order));
  const parts: Buffer[] = [];
  let prevTick = 0;

  for (const ev of sorted) {
    const safeTick = Math.max(prevTick, Math.round(ev.tick));
    const delta = safeTick - prevTick;
    prevTick = safeTick;
    parts.push(Buffer.from(encodeVlq(delta)), ev.payload);
  }

  // Mandatory FF 2F 00 End-of-Track
  parts.push(Buffer.from([0x00, 0xff, 0x2f, 0x00]));
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(8);
  header.write('MTrk', 0, 4, 'ascii');
  header.writeUInt32BE(body.length >>> 0, 4);
  return Buffer.concat([header, body]);
}

function secondsToTicks(sec: number, bpm: number, ppq: number): number {
  if (!Number.isFinite(sec) || sec <= 0) return 0;
  return Math.min(0x0fffffff, Math.max(0, Math.round((sec * bpm * ppq) / 60)));
}

function safeToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'seedance_markers';
}

/**
 * Exports a binary Standard MIDI File Type 1 (.mid) with Conductor track (tempo, 4/4,
 * SMPTE offset, sorted markers) and Spotting Cues track (sorted text cues).
 */
export async function exportMidiMarkers(input: DAWExportInput): Promise<DAWBinaryExport> {
  const { timeline, spottingSheet } = input;
  const bpm = input.bpm ?? 120;
  if (!Number.isFinite(bpm) || bpm < 4 || bpm > 999) {
    throw new Error(`Invalid MIDI BPM (${bpm}): must be a finite number between 4 and 999`);
  }
  const ppq = 480;
  const warnings: string[] = [];

  // Track 0: Conductor (Name, Tempo, TimeSig, SMPTE Offset, Markers)
  const track0Events: RawTrackEvent[] = [];
  let order0 = 0;

  const conductorName = `Conductor - ${input.projectTitle ?? timeline.name}`;
  track0Events.push({
    tick: 0,
    order: order0++,
    payload: buildMetaEvent(0x03, Buffer.from(conductorName, 'utf8')),
  });

  const tempoMicros = Math.max(1, Math.min(0xffffff, Math.round(60_000_000 / bpm)));
  const tempoBytes = Buffer.from([
    (tempoMicros >>> 16) & 0xff,
    (tempoMicros >>> 8) & 0xff,
    tempoMicros & 0xff,
  ]);
  track0Events.push({
    tick: 0,
    order: order0++,
    payload: buildMetaEvent(0x51, tempoBytes),
  });

  // 4/4 time signature: 4, 2 (2^2=4), 24 clocks/metronome, 8 thirty-seconds/quarter
  track0Events.push({
    tick: 0,
    order: order0++,
    payload: buildMetaEvent(0x58, Buffer.from([0x04, 0x02, 0x18, 0x08])),
  });

  // SMPTE Offset FF 54 05 hr mn se fr ff
  // Top 2 bits of hr: 00 = 24fps, 01 (0x20) = 25fps, 10 (0x40) = 30df, 11 (0x60) = 30ndf
  let smpteRateBits = 0x00;
  if (timeline.fps === 25) {
    smpteRateBits = 0x20;
  } else if (timeline.fps === 30) {
    smpteRateBits = 0x60;
  } else if (timeline.fps === 60) {
    smpteRateBits = 0x60;
    warnings.push('MIDI SMPTE offset does not support 60fps natively; encoded as 30fps NDF');
  }
  track0Events.push({
    tick: 0,
    order: order0++,
    payload: buildMetaEvent(0x54, Buffer.from([smpteRateBits, 0, 0, 0, 0])),
  });

  if (timeline.markers.length > 0) {
    for (const m of timeline.markers) {
      track0Events.push({
        tick: secondsToTicks(m.timeSec, bpm, ppq),
        order: order0++,
        payload: buildMetaEvent(0x06, Buffer.from(m.label, 'utf8')),
      });
    }
  } else if (spottingSheet && spottingSheet.cues.length > 0) {
    const fps = spottingSheet.fps || timeline.fps || 24;
    for (const cue of spottingSheet.cues) {
      const sec = cue.framesIn / fps;
      const label = `${cue.cueId} [${cue.stem}] ${cue.description}`;
      track0Events.push({
        tick: secondsToTicks(sec, bpm, ppq),
        order: order0++,
        payload: buildMetaEvent(0x06, Buffer.from(label, 'utf8')),
      });
    }
  } else {
    let emittedClipMarker = false;
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        track0Events.push({
          tick: secondsToTicks(clip.startSec, bpm, ppq),
          order: order0++,
          payload: buildMetaEvent(0x06, Buffer.from(`${track.name}: ${clip.label}`, 'utf8')),
        });
        emittedClipMarker = true;
      }
    }
    if (!emittedClipMarker) {
      track0Events.push({
        tick: 0,
        order: order0++,
        payload: buildMetaEvent(0x06, Buffer.from('00:00:00:00 Start', 'utf8')),
      });
    }
  }

  // Track 1: Spotting Cues & Timeline Audio Clips
  const track1Events: RawTrackEvent[] = [];
  let order1 = 0;

  track1Events.push({
    tick: 0,
    order: order1++,
    payload: buildMetaEvent(0x03, Buffer.from('Spotting Cues', 'utf8')),
  });

  if (spottingSheet && spottingSheet.cues.length > 0) {
    const fps = spottingSheet.fps || 24;
    for (const cue of spottingSheet.cues) {
      const sec = cue.framesIn / fps;
      const text = `[${cue.cueId}] [${cue.stem}] ${cue.description}`;
      track1Events.push({
        tick: secondsToTicks(sec, bpm, ppq),
        order: order1++,
        payload: buildMetaEvent(0x01, Buffer.from(text, 'utf8')),
      });
    }
  } else {
    for (const track of timeline.tracks) {
      if (track.kind === 'video' || track.kind === 'subtitle' || track.kind === 'overlay') continue;
      for (const clip of track.clips) {
        const text = `[${track.kind.toUpperCase()}] ${clip.label}`;
        track1Events.push({
          tick: secondsToTicks(clip.startSec, bpm, ppq),
          order: order1++,
          payload: buildMetaEvent(0x01, Buffer.from(text, 'utf8')),
        });
      }
    }
  }

  const tracks = [buildTrackChunk(track0Events), buildTrackChunk(track1Events)];

  const mthd = Buffer.alloc(14);
  mthd.write('MThd', 0, 4, 'ascii');
  mthd.writeUInt32BE(6, 4);
  mthd.writeUInt16BE(1, 8); // SMF Type 1
  mthd.writeUInt16BE(tracks.length, 10);
  mthd.writeUInt16BE(ppq, 12);

  const buffer = Buffer.concat([mthd, ...tracks]);
  const safeBase = safeToken(input.projectTitle ?? timeline.name);

  return {
    format: 'midi',
    filename: `${safeBase}.mid`,
    mimeType: 'audio/midi',
    buffer,
    fileCount: 1,
    spottingSheetIncluded: Boolean(spottingSheet),
    warnings,
  };
}

/**
 * Binary Standard MIDI File parser/validator verifying MThd, exact track count, VLQ decoding,
 * tempo, SMPTE rate, markers, text cues, and FF 2F 00 End-of-Track on every track.
 */
export function parseMidi(buffer: Buffer): ParsedMidiFile {
  if (buffer.length < 14 || buffer.toString('ascii', 0, 4) !== 'MThd') {
    throw new Error('Invalid MIDI file: missing MThd header');
  }
  const headerLen = buffer.readUInt32BE(4);
  if (headerLen < 6 || 8 + headerLen > buffer.length) {
    throw new Error(`Invalid MIDI MThd length: ${headerLen}`);
  }
  const format = buffer.readUInt16BE(8);
  const numTracks = buffer.readUInt16BE(10);
  const division = buffer.readUInt16BE(12);

  let offset = 8 + headerLen;
  const tracks: ParsedMidiTrack[] = [];
  const markers: Array<{ tick: number; text: string }> = [];
  const textCues: Array<{ tick: number; text: string }> = [];
  let tempoMicros: number | undefined;
  let tempoBpm: number | undefined;
  let smpteFps: number | undefined;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkLen = buffer.readUInt32BE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLen;
    if (chunkEnd > buffer.length) {
      throw new Error(`Truncated MIDI chunk "${chunkId}"`);
    }
    offset = chunkEnd;
    if (chunkId !== 'MTrk') continue;

    let pos = chunkStart;
    let absTick = 0;
    let trackName: string | undefined;
    let hasEndOfTrack = false;
    const events: ParsedMidiEvent[] = [];

    while (pos < chunkEnd) {
      const deltaRes = decodeVlq(buffer, pos);
      if (deltaRes.nextOffset > chunkEnd) {
        throw new Error(`Truncated MIDI delta-time VLQ at offset ${pos}`);
      }
      absTick += deltaRes.value;
      pos = deltaRes.nextOffset;
      if (pos >= chunkEnd) break;

      const status = buffer[pos++]!;
      if (status === 0xff) {
        if (pos >= chunkEnd) {
          throw new Error(`Truncated MIDI meta-event type at offset ${pos}`);
        }
        const metaType = buffer[pos++]!;
        if (pos >= chunkEnd) {
          throw new Error(`Truncated MIDI meta-event length at offset ${pos}`);
        }
        const lenRes = decodeVlq(buffer, pos);
        pos = lenRes.nextOffset;
        if (pos > chunkEnd || pos + lenRes.value > chunkEnd) {
          throw new Error(
            `Truncated MIDI meta-event 0x${metaType.toString(16)} payload: declared ${lenRes.value} bytes exceeds track chunk boundary`
          );
        }
        const data = buffer.subarray(pos, pos + lenRes.value);
        pos += lenRes.value;

        const ev: ParsedMidiEvent = { tick: absTick, metaType };
        if (metaType === 0x03) {
          trackName = data.toString('utf8');
          ev.text = trackName;
        } else if (metaType === 0x06) {
          const text = data.toString('utf8');
          ev.text = text;
          markers.push({ tick: absTick, text });
        } else if (metaType === 0x01) {
          const text = data.toString('utf8');
          ev.text = text;
          textCues.push({ tick: absTick, text });
        } else if (metaType === 0x51 && data.length === 3) {
          const us = (data[0]! << 16) | (data[1]! << 8) | data[2]!;
          if (us === 0) {
            throw new Error('Invalid MIDI Set Tempo meta-event: microseconds per quarter note must be > 0');
          }
          ev.tempoMicros = us;
          tempoMicros = us;
          tempoBpm = 60_000_000 / us;
        } else if (metaType === 0x54 && data.length === 5) {
          const rateCode = (data[0]! >>> 5) & 0x03;
          const fps = rateCode === 0 ? 24 : rateCode === 1 ? 25 : 30;
          smpteFps = fps;
          ev.smpte = {
            fps,
            hours: data[0]! & 0x1f,
            minutes: data[1]!,
            seconds: data[2]!,
            frames: data[3]!,
          };
        } else if (metaType === 0x2f) {
          hasEndOfTrack = true;
        }
        events.push(ev);
      } else if (status === 0xf0 || status === 0xf7) {
        if (pos >= chunkEnd) {
          throw new Error(`Truncated MIDI sysex length at offset ${pos}`);
        }
        const lenRes = decodeVlq(buffer, pos);
        if (lenRes.nextOffset > chunkEnd || lenRes.nextOffset + lenRes.value > chunkEnd) {
          throw new Error(
            `Truncated MIDI sysex payload: declared ${lenRes.value} bytes exceeds track chunk boundary`
          );
        }
        pos = lenRes.nextOffset + lenRes.value;
      } else {
        // Channel message fallback skipping
        const msgType = status & 0xf0;
        const skipBytes = msgType === 0xc0 || msgType === 0xd0 ? 1 : 2;
        if (pos + skipBytes > chunkEnd) {
          throw new Error(`Truncated MIDI channel event 0x${status.toString(16)} at offset ${pos}`);
        }
        pos += skipBytes;
      }
    }

    tracks.push({ name: trackName, events, hasEndOfTrack });
  }

  if (tracks.length !== numTracks) {
    throw new Error(`MIDI MThd declared ${numTracks} tracks, found ${tracks.length}`);
  }

  return {
    format,
    numTracks,
    division,
    tempoBpm,
    tempoMicros,
    smpteFps,
    markers,
    textCues,
    tracks,
  };
}
