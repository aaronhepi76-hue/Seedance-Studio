import { z } from 'zod';

export const TrackKindSchema = z.enum([
  'video',
  'dialogue',
  'sfx',
  'ambience',
  'music',
  'master_mix',
  'subtitle',
  'overlay',
]);
export type TrackKind = z.infer<typeof TrackKindSchema>;

export const TransitionTypeSchema = z.enum([
  'cut',
  'crossfade',
  'fade_to_black',
  'wipe_left',
  'wipe_right',
]);
export type TransitionType = z.infer<typeof TransitionTypeSchema>;

export const ClipTransitionSchema = z.object({
  type: TransitionTypeSchema,
  durationSec: z.number().nonnegative(),
});
export type ClipTransition = z.infer<typeof ClipTransitionSchema>;

export const ClipOverlaySchema = z.object({
  style: z.enum(['title', 'lower_third', 'subtitle', 'caption']),
  text: z.string(),
  subtext: z.string().optional(),
  position: z.enum(['top', 'center', 'bottom', 'bottom_left']).default('bottom'),
  fontSize: z.number().positive().optional(),
  color: z.string().optional(),
  bgColor: z.string().optional(),
});
export type ClipOverlay = z.infer<typeof ClipOverlaySchema>;

export const TimelineClipSchema = z.object({
  id: z.string().min(1),
  trackId: z.string().min(1),
  shotId: z.string().optional(),
  assetId: z.string().optional(),
  label: z.string(),
  startSec: z.number().nonnegative(),
  durationSec: z.number().positive(),
  sourceInSec: z.number().nonnegative().default(0),
  sourceOutSec: z.number().nonnegative().optional(),
  speed: z.number().min(0.25).max(4.0).default(1.0),
  opacity: z.number().min(0).max(1).optional(),
  volumeDb: z.number().min(-60).max(12).optional(),
  pan: z.number().min(-1).max(1).optional(),
  fadeInSec: z.number().nonnegative().optional(),
  fadeOutSec: z.number().nonnegative().optional(),
  transitionIn: ClipTransitionSchema.optional(),
  transitionOut: ClipTransitionSchema.optional(),
  overlay: ClipOverlaySchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type TimelineClip = z.infer<typeof TimelineClipSchema>;

export const TrackEqSchema = z.object({
  lowDb: z.number().min(-24).max(24).default(0),
  midDb: z.number().min(-24).max(24).default(0),
  highDb: z.number().min(-24).max(24).default(0),
});
export type TrackEq = z.infer<typeof TrackEqSchema>;

export const TimelineTrackSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: TrackKindSchema,
  muted: z.boolean().default(false),
  solo: z.boolean().default(false),
  locked: z.boolean().default(false),
  volumeDb: z.number().min(-60).max(12).default(0),
  pan: z.number().min(-1).max(1).default(0),
  eq: TrackEqSchema.optional(),
  clips: z.array(TimelineClipSchema).default([]),
});
export type TimelineTrack = z.infer<typeof TimelineTrackSchema>;

export const TimelineMarkerSchema = z.object({
  id: z.string().min(1),
  timeSec: z.number().nonnegative(),
  label: z.string(),
  color: z.string().optional(),
  cueId: z.string().optional(),
});
export type TimelineMarker = z.infer<typeof TimelineMarkerSchema>;

export const MixBusCompressorSchema = z.object({
  enabled: z.boolean().default(false),
  thresholdDb: z.number().min(-60).max(0).default(-18),
  ratio: z.number().min(1).max(20).default(3),
  attackMs: z.number().min(0.1).max(200).default(10),
  releaseMs: z.number().min(10).max(2000).default(120),
});
export type MixBusCompressor = z.infer<typeof MixBusCompressorSchema>;

export const MixBusStateSchema = z.object({
  busId: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['dialogue', 'sfx', 'ambience', 'music', 'master']),
  volumeDb: z.number().min(-60).max(12).default(0),
  pan: z.number().min(-1).max(1).default(0),
  muted: z.boolean().default(false),
  solo: z.boolean().default(false),
  eq: TrackEqSchema.default({ lowDb: 0, midDb: 0, highDb: 0 }),
  compressor: MixBusCompressorSchema.optional(),
  reverbSend: z.number().min(0).max(1).optional(),
  useDawMixdown: z.boolean().optional(),
  dawMixdownAssetId: z.string().optional(),
});
export type MixBusState = z.infer<typeof MixBusStateSchema>;

export const TimelineProjectSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().optional(),
  name: z.string().min(1),
  fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(60)]).default(24),
  width: z.number().int().positive().default(1920),
  height: z.number().int().positive().default(1080),
  sampleRate: z.union([z.literal(48000), z.literal(44100)]).default(48000),
  tracks: z.array(TimelineTrackSchema).default([]),
  markers: z.array(TimelineMarkerSchema).default([]),
  mixBuses: z.array(MixBusStateSchema).optional(),
  revision: z.number().int().nonnegative().default(1),
});
export type TimelineProject = z.infer<typeof TimelineProjectSchema>;

export const NLEExportFormatSchema = z.enum([
  'mp4',
  'webm',
  'otio',
  'fcpxml',
  'edl',
  'srt',
]);
export type NLEExportFormat = z.infer<typeof NLEExportFormatSchema>;

export const TimelineEditOperationSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_clip'), trackId: z.string(), clip: TimelineClipSchema }),
  z.object({
    op: z.literal('trim_clip'),
    clipId: z.string(),
    startSec: z.number().nonnegative().optional(),
    durationSec: z.number().positive().optional(),
    sourceInSec: z.number().nonnegative().optional(),
    sourceOutSec: z.number().nonnegative().optional(),
  }),
  z.object({ op: z.literal('split_clip'), clipId: z.string(), splitAtSec: z.number().positive() }),
  z.object({
    op: z.literal('move_clip'),
    clipId: z.string(),
    targetTrackId: z.string().optional(),
    startSec: z.number().nonnegative(),
  }),
  z.object({ op: z.literal('slip_clip'), clipId: z.string(), deltaSourceSec: z.number() }),
  z.object({ op: z.literal('delete_clip'), clipId: z.string() }),
  z.object({ op: z.literal('set_speed'), clipId: z.string(), speed: z.number().min(0.25).max(4.0) }),
  z.object({
    op: z.literal('set_transition'),
    clipId: z.string(),
    edge: z.enum(['in', 'out']),
    transition: ClipTransitionSchema,
  }),
  z.object({
    op: z.literal('add_overlay'),
    trackId: z.string(),
    startSec: z.number().nonnegative(),
    durationSec: z.number().positive(),
    overlay: ClipOverlaySchema,
  }),
  z.object({ op: z.literal('update_overlay'), clipId: z.string(), overlay: ClipOverlaySchema }),
  z.object({ op: z.literal('add_track'), track: TimelineTrackSchema }),
  z.object({ op: z.literal('remove_track'), trackId: z.string() }),
  z.object({
    op: z.literal('update_track'),
    trackId: z.string(),
    patch: z.object({
      name: z.string().optional(),
      muted: z.boolean().optional(),
      solo: z.boolean().optional(),
      locked: z.boolean().optional(),
      volumeDb: z.number().min(-60).max(12).optional(),
      pan: z.number().min(-1).max(1).optional(),
      eq: TrackEqSchema.optional(),
    }),
  }),
  z.object({ op: z.literal('add_marker'), marker: TimelineMarkerSchema }),
  z.object({ op: z.literal('remove_marker'), markerId: z.string() }),
  z.object({ op: z.literal('auto_assemble_from_shots'), shotIds: z.array(z.string()).optional() }),
]);
export type TimelineEditOperation = z.infer<typeof TimelineEditOperationSchema>;
