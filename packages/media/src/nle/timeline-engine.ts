import {
  ClipOverlaySchema,
  ClipTransitionSchema,
  TimelineClipSchema,
  TimelineMarkerSchema,
  TimelineProjectSchema,
  TimelineTrackSchema,
  deepClone,
  generateId,
  type AssetRecord,
  type ClipOverlay,
  type ClipTransition,
  type Shot,
  type TimelineClip,
  type TimelineEditOperation,
  type TimelineMarker,
  type TimelineProject,
  type TimelineTrack,
  type TrackEq,
} from '@seedance/core';

export const MIN_CLIP_DURATION_SEC = 0.04;

export type TimelineErrorCode =
  | 'TRACK_NOT_FOUND'
  | 'CLIP_NOT_FOUND'
  | 'MARKER_NOT_FOUND'
  | 'TRACK_LOCKED'
  | 'DUPLICATE_TRACK_ID'
  | 'DUPLICATE_CLIP_ID'
  | 'INVALID_BOUNDS'
  | 'INVALID_SPLIT_POINT'
  | 'INVALID_SPEED'
  | 'INVALID_OPERATION'
  | 'OUTPUT_OVERWRITES_INPUT';

export class TimelineError extends Error {
  public readonly code: TimelineErrorCode;

  constructor(code: TimelineErrorCode, message: string) {
    super(message);
    this.name = 'TimelineError';
    this.code = code;
  }
}

export interface TimelineEngineOptions {
  maxHistory?: number;
  assetDurations?: Record<string, number>;
}

export interface TrimClipParams {
  startSec?: number;
  durationSec?: number;
  sourceInSec?: number;
  sourceOutSec?: number;
  mediaDurationSec?: number;
}

export interface UpdateTrackPatch {
  name?: string;
  muted?: boolean;
  solo?: boolean;
  locked?: boolean;
  volumeDb?: number;
  pan?: number;
  eq?: Partial<TrackEq>;
}

export interface EditTimelineToolCallInput {
  operation:
    | 'add_clip'
    | 'trim_clip'
    | 'split_clip'
    | 'move_clip'
    | 'slip_clip'
    | 'delete_clip'
    | 'set_speed'
    | 'set_transition'
    | 'add_overlay'
    | 'update_overlay'
    | 'add_track'
    | 'remove_track'
    | 'update_track'
    | 'duplicate_clip'
    | 'reorder_clip'
    | 'add_marker'
    | 'remove_marker'
    | 'undo'
    | 'redo';
  clipId?: string;
  trackId?: string;
  payload?: Record<string, unknown>;
}

export interface EditTimelineToolCallResult {
  timeline: TimelineProject;
  appliedOperation: string;
  canUndo: boolean;
  canRedo: boolean;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function effectiveSourceOut(clip: TimelineClip): number {
  return clip.sourceOutSec ?? clip.sourceInSec + clip.durationSec * clip.speed;
}

function sortTrackClips(track: TimelineTrack): void {
  track.clips.sort((a, b) => {
    if (Math.abs(a.startSec - b.startSec) > 1e-6) {
      return a.startSec - b.startSec;
    }
    return a.id.localeCompare(b.id);
  });
}

function reclampTrackTransitions(track: TimelineTrack): void {
  sortTrackClips(track);
  for (let i = 0; i < track.clips.length; i++) {
    const clip = track.clips[i]!;
    const prev = i > 0 ? track.clips[i - 1] : undefined;
    const next = i < track.clips.length - 1 ? track.clips[i + 1] : undefined;

    if (clip.transitionIn) {
      if (clip.transitionIn.type === 'cut') {
        clip.transitionIn = { type: 'cut', durationSec: 0 };
      } else {
        const maxDur = prev
          ? Math.min(clip.durationSec, prev.durationSec) / 2
          : clip.durationSec / 2;
        clip.transitionIn = {
          type: clip.transitionIn.type,
          durationSec: Math.max(0, Math.min(clip.transitionIn.durationSec, maxDur)),
        };
      }
    }

    if (clip.transitionOut) {
      if (clip.transitionOut.type === 'cut') {
        clip.transitionOut = { type: 'cut', durationSec: 0 };
      } else {
        const maxDur = next
          ? Math.min(clip.durationSec, next.durationSec) / 2
          : clip.durationSec / 2;
        clip.transitionOut = {
          type: clip.transitionOut.type,
          durationSec: Math.max(0, Math.min(clip.transitionOut.durationSec, maxDur)),
        };
      }
    }
  }
}

export class TimelineEngine {
  private state: TimelineProject;
  private undoStack: TimelineProject[] = [];
  private redoStack: TimelineProject[] = [];
  private readonly maxHistory: number;
  private readonly assetDurations = new Map<string, number>();

  constructor(initial: Partial<TimelineProject> & { id: string; name: string }, options?: TimelineEngineOptions) {
    this.state = TimelineProjectSchema.parse(initial);
    this.maxHistory = Math.max(1, options?.maxHistory ?? 100);
    if (options?.assetDurations) {
      for (const [assetId, dur] of Object.entries(options.assetDurations)) {
        if (Number.isFinite(dur) && dur > 0) {
          this.assetDurations.set(assetId, dur);
        }
      }
    }
  }

  public static createDefault(params: {
    id?: string;
    projectId?: string;
    name?: string;
    fps?: 24 | 25 | 30 | 60;
    width?: number;
    height?: number;
    sampleRate?: 48000 | 44100;
  } = {}): TimelineEngine {
    const project = TimelineProjectSchema.parse({
      id: params.id ?? generateId('tl'),
      projectId: params.projectId,
      name: params.name ?? 'Main Timeline',
      fps: params.fps ?? 24,
      width: params.width ?? 1920,
      height: params.height ?? 1080,
      sampleRate: params.sampleRate ?? 48000,
      tracks: [
        { id: 'v1', name: 'Video 1', kind: 'video', clips: [] },
        { id: 'a_dx', name: 'Dialogue', kind: 'dialogue', clips: [] },
        { id: 'a_sfx', name: 'SFX', kind: 'sfx', clips: [] },
        { id: 'a_mx', name: 'Music', kind: 'music', clips: [] },
        { id: 'sub1', name: 'Subtitles', kind: 'subtitle', clips: [] },
      ],
      markers: [],
      revision: 1,
    });
    return new TimelineEngine(project);
  }

  public getState(): TimelineProject {
    return deepClone(this.state);
  }

  public replaceStatePreservingHistory(next: TimelineProject): TimelineProject {
    this.state = TimelineProjectSchema.parse(deepClone(next));
    return this.getState();
  }

  public getDurationSec(): number {
    let maxEnd = 0;
    for (const track of this.state.tracks) {
      for (const clip of track.clips) {
        const end = clip.startSec + clip.durationSec;
        if (end > maxEnd) maxEnd = end;
      }
    }
    return maxEnd;
  }

  public canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public registerAssetDuration(assetId: string, durationSec: number): void {
    if (Number.isFinite(durationSec) && durationSec > 0) {
      this.assetDurations.set(assetId, durationSec);
    }
  }

  public undo(): TimelineProject {
    if (this.undoStack.length === 0) {
      return this.getState();
    }
    this.redoStack.push(deepClone(this.state));
    this.state = this.undoStack.pop()!;
    return this.getState();
  }

  public redo(): TimelineProject {
    if (this.redoStack.length === 0) {
      return this.getState();
    }
    this.undoStack.push(deepClone(this.state));
    this.state = this.redoStack.pop()!;
    return this.getState();
  }

  private commit(mutator: (draft: TimelineProject) => void): TimelineProject {
    const draft = deepClone(this.state);
    mutator(draft);
    for (const track of draft.tracks) {
      sortTrackClips(track);
    }
    draft.markers.sort((a, b) => {
      if (Math.abs(a.timeSec - b.timeSec) > 1e-6) return a.timeSec - b.timeSec;
      return a.id.localeCompare(b.id);
    });
    draft.revision += 1;
    const validated = TimelineProjectSchema.parse(draft);

    this.undoStack.push(deepClone(this.state));
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    this.redoStack = [];
    this.state = validated;
    return this.getState();
  }

  private findTrack(draft: TimelineProject, trackId: string): TimelineTrack {
    const track = draft.tracks.find((t) => t.id === trackId);
    if (!track) {
      throw new TimelineError('TRACK_NOT_FOUND', `Track not found: ${trackId}`);
    }
    return track;
  }

  private findClip(
    draft: TimelineProject,
    clipId: string
  ): { track: TimelineTrack; clip: TimelineClip; index: number } {
    for (const track of draft.tracks) {
      const idx = track.clips.findIndex((c) => c.id === clipId);
      if (idx >= 0) {
        return { track, clip: track.clips[idx]!, index: idx };
      }
    }
    throw new TimelineError('CLIP_NOT_FOUND', `Clip not found: ${clipId}`);
  }

  private assertNotLocked(track: TimelineTrack): void {
    if (track.locked) {
      throw new TimelineError('TRACK_LOCKED', `Track "${track.id}" is locked`);
    }
  }

  private hasClipId(draft: TimelineProject, clipId: string): boolean {
    return draft.tracks.some((t) => t.clips.some((c) => c.id === clipId));
  }

  public addTrack(
    trackInput: Partial<TimelineTrack> & Pick<TimelineTrack, 'name' | 'kind'>
  ): TimelineProject {
    return this.commit((draft) => {
      const parsed = TimelineTrackSchema.parse({
        id: trackInput.id ?? generateId('trk'),
        ...trackInput,
      });
      if (draft.tracks.some((t) => t.id === parsed.id)) {
        throw new TimelineError('DUPLICATE_TRACK_ID', `Track id already exists: ${parsed.id}`);
      }
      draft.tracks.push(parsed);
    });
  }

  public removeTrack(trackId: string): TimelineProject {
    return this.commit((draft) => {
      const idx = draft.tracks.findIndex((t) => t.id === trackId);
      if (idx < 0) {
        throw new TimelineError('TRACK_NOT_FOUND', `Track not found: ${trackId}`);
      }
      this.assertNotLocked(draft.tracks[idx]!);
      draft.tracks.splice(idx, 1);
    });
  }

  public updateTrack(trackId: string, patch: UpdateTrackPatch): TimelineProject {
    return this.commit((draft) => {
      const track = this.findTrack(draft, trackId);
      const hasOtherChanges =
        patch.name !== undefined ||
        patch.muted !== undefined ||
        patch.solo !== undefined ||
        patch.volumeDb !== undefined ||
        patch.pan !== undefined ||
        patch.eq !== undefined;

      if (track.locked && patch.locked !== false && hasOtherChanges) {
        throw new TimelineError('TRACK_LOCKED', `Track "${trackId}" is locked`);
      }

      if (patch.locked !== undefined) track.locked = patch.locked;
      if (patch.name !== undefined && patch.name.trim().length > 0) track.name = patch.name;
      if (patch.muted !== undefined) track.muted = patch.muted;
      if (patch.solo !== undefined) track.solo = patch.solo;
      if (patch.volumeDb !== undefined) track.volumeDb = clamp(patch.volumeDb, -60, 12);
      if (patch.pan !== undefined) track.pan = clamp(patch.pan, -1, 1);
      if (patch.eq !== undefined) {
        const cur = track.eq ?? { lowDb: 0, midDb: 0, highDb: 0 };
        track.eq = {
          lowDb: clamp(patch.eq.lowDb ?? cur.lowDb, -24, 24),
          midDb: clamp(patch.eq.midDb ?? cur.midDb, -24, 24),
          highDb: clamp(patch.eq.highDb ?? cur.highDb, -24, 24),
        };
      }
    });
  }

  public addClip(
    trackId: string,
    clipInput: Omit<Partial<TimelineClip>, 'trackId'> & {
      startSec: number;
      durationSec: number;
    }
  ): TimelineProject {
    return this.commit((draft) => {
      const track = this.findTrack(draft, trackId);
      this.assertNotLocked(track);

      if (!Number.isFinite(clipInput.durationSec) || clipInput.durationSec < MIN_CLIP_DURATION_SEC) {
        throw new TimelineError(
          'INVALID_BOUNDS',
          `Clip durationSec must be >= ${MIN_CLIP_DURATION_SEC}s, received ${clipInput.durationSec}`
        );
      }

      const id = clipInput.id ?? generateId('clip');
      if (this.hasClipId(draft, id)) {
        throw new TimelineError('DUPLICATE_CLIP_ID', `Clip id already exists: ${id}`);
      }

      const speed = clipInput.speed ?? 1.0;
      if (!Number.isFinite(speed) || speed < 0.25 || speed > 4.0) {
        throw new TimelineError('INVALID_SPEED', `Speed must be in [0.25, 4.0], received ${speed}`);
      }

      const sourceInSec = Math.max(0, clipInput.sourceInSec ?? 0);
      let durationSec = clipInput.durationSec;
      let sourceOutSec = clipInput.sourceOutSec ?? sourceInSec + durationSec * speed;
      const minSourceSpan = MIN_CLIP_DURATION_SEC * speed;

      if (
        !Number.isFinite(sourceInSec) ||
        !Number.isFinite(sourceOutSec) ||
        sourceOutSec <= sourceInSec ||
        sourceOutSec - sourceInSec < minSourceSpan - 1e-9
      ) {
        throw new TimelineError(
          'INVALID_BOUNDS',
          `Invalid clip source bounds: sourceInSec (${sourceInSec}) and sourceOutSec (${sourceOutSec}) must span at least ${minSourceSpan.toFixed(4)}s`
        );
      }

      const mediaDur = clipInput.assetId ? this.assetDurations.get(clipInput.assetId) : undefined;
      if (mediaDur !== undefined && sourceOutSec > mediaDur) {
        sourceOutSec = mediaDur;
        if (sourceOutSec <= sourceInSec || sourceOutSec - sourceInSec < minSourceSpan - 1e-9) {
          throw new TimelineError(
            'INVALID_BOUNDS',
            `sourceInSec (${sourceInSec}) exceeds available asset duration (${mediaDur})`
          );
        }
        durationSec = Math.max(MIN_CLIP_DURATION_SEC, (sourceOutSec - sourceInSec) / speed);
      }

      const clip = TimelineClipSchema.parse({
        ...clipInput,
        id,
        trackId,
        label: clipInput.label ?? id,
        startSec: Math.max(0, clipInput.startSec),
        durationSec,
        sourceInSec,
        sourceOutSec,
        speed,
      });

      track.clips.push(clip);
      reclampTrackTransitions(track);
    });
  }

  public trimClip(clipId: string, params: TrimClipParams): TimelineProject {
    return this.commit((draft) => {
      const { track, clip } = this.findClip(draft, clipId);
      this.assertNotLocked(track);

      const mediaDur =
        params.mediaDurationSec ??
        (clip.assetId ? this.assetDurations.get(clip.assetId) : undefined);
      const minSourceSpan = MIN_CLIP_DURATION_SEC * clip.speed;
      const curSourceOut = effectiveSourceOut(clip);

      const sourceDriven = params.sourceInSec !== undefined || params.sourceOutSec !== undefined;

      if (sourceDriven) {
        if (
          params.sourceInSec !== undefined &&
          params.sourceOutSec !== undefined &&
          params.sourceInSec >= params.sourceOutSec
        ) {
          throw new TimelineError(
            'INVALID_BOUNDS',
            `Invalid trim source bounds: sourceInSec (${params.sourceInSec}) must be less than sourceOutSec (${params.sourceOutSec})`
          );
        }

        const newSourceIn = Math.max(0, params.sourceInSec ?? clip.sourceInSec);
        let newSourceOut = params.sourceOutSec ?? curSourceOut;

        if (!Number.isFinite(newSourceIn) || !Number.isFinite(newSourceOut)) {
          throw new TimelineError('INVALID_BOUNDS', 'Trim source bounds must be finite numbers');
        }

        if (mediaDur !== undefined) {
          if (newSourceIn >= mediaDur - minSourceSpan + 1e-9) {
            throw new TimelineError(
              'INVALID_BOUNDS',
              `Trim sourceInSec (${newSourceIn}) leaves less than minimum duration within asset duration (${mediaDur}s)`
            );
          }
          newSourceOut = Math.min(newSourceOut, mediaDur);
        }

        if (newSourceOut <= newSourceIn || newSourceOut - newSourceIn < minSourceSpan - 1e-9) {
          throw new TimelineError(
            'INVALID_BOUNDS',
            `Trimmed clip source range [${newSourceIn}, ${newSourceOut}] is below minimum duration`
          );
        }

        clip.sourceInSec = newSourceIn;
        clip.sourceOutSec = newSourceOut;
        clip.durationSec = Math.max(MIN_CLIP_DURATION_SEC, (newSourceOut - newSourceIn) / clip.speed);
        if (params.startSec !== undefined) {
          clip.startSec = Math.max(0, params.startSec);
        }
      } else {
        if (params.durationSec !== undefined && params.durationSec <= 0) {
          throw new TimelineError(
            'INVALID_BOUNDS',
            `Clip durationSec must be positive, received ${params.durationSec}`
          );
        }

        if (params.startSec !== undefined && params.durationSec === undefined) {
          // Left-edge trim keeping right timeline edge fixed
          const oldEnd = clip.startSec + clip.durationSec;
          let targetStart = Math.max(0, params.startSec);
          if (targetStart > oldEnd - MIN_CLIP_DURATION_SEC) {
            targetStart = oldEnd - MIN_CLIP_DURATION_SEC;
          }
          const deltaTimeline = targetStart - clip.startSec;
          let newSourceIn = clip.sourceInSec + deltaTimeline * clip.speed;
          if (newSourceIn < 0) {
            // Cannot trim earlier than source 0
            const allowedBackTimeline = clip.sourceInSec / clip.speed;
            targetStart = Math.max(0, clip.startSec - allowedBackTimeline);
            newSourceIn = 0;
          }
          if (curSourceOut - newSourceIn < minSourceSpan) {
            newSourceIn = Math.max(0, curSourceOut - minSourceSpan);
          }
          clip.sourceInSec = newSourceIn;
          clip.sourceOutSec = curSourceOut;
          clip.startSec = targetStart;
          clip.durationSec = Math.max(MIN_CLIP_DURATION_SEC, (curSourceOut - newSourceIn) / clip.speed);
        } else if (params.durationSec !== undefined) {
          let newDur = Math.max(MIN_CLIP_DURATION_SEC, params.durationSec);
          let newSourceOut = clip.sourceInSec + newDur * clip.speed;
          if (mediaDur !== undefined && newSourceOut > mediaDur) {
            newSourceOut = mediaDur;
            newDur = (newSourceOut - clip.sourceInSec) / clip.speed;
            if (newDur < MIN_CLIP_DURATION_SEC - 1e-9) {
              throw new TimelineError(
                'INVALID_BOUNDS',
                `Trimmed duration exceeds available asset duration (${mediaDur}s)`
              );
            }
            newDur = Math.max(MIN_CLIP_DURATION_SEC, newDur);
          }
          clip.durationSec = newDur;
          clip.sourceOutSec = newSourceOut;
          if (params.startSec !== undefined) {
            clip.startSec = Math.max(0, params.startSec);
          }
        }
      }

      reclampTrackTransitions(track);
    });
  }

  public splitClip(
    clipId: string,
    splitAtSec: number
  ): { leftClip: TimelineClip; rightClip: TimelineClip; timeline: TimelineProject } {
    let leftId = clipId;
    let rightId = '';

    const timeline = this.commit((draft) => {
      const { track, clip } = this.findClip(draft, clipId);
      this.assertNotLocked(track);

      const minSplit = clip.startSec + MIN_CLIP_DURATION_SEC;
      const maxSplit = clip.startSec + clip.durationSec - MIN_CLIP_DURATION_SEC;
      if (!Number.isFinite(splitAtSec) || splitAtSec <= minSplit - 1e-9 || splitAtSec >= maxSplit + 1e-9) {
        throw new TimelineError(
          'INVALID_SPLIT_POINT',
          `Split point ${splitAtSec}s must lie strictly inside clip range (${minSplit.toFixed(3)}s, ${maxSplit.toFixed(3)}s)`
        );
      }

      const leftDuration = splitAtSec - clip.startSec;
      const rightDuration = clip.durationSec - leftDuration;
      const origSourceOut = effectiveSourceOut(clip);
      const splitSourceSec = clip.sourceInSec + leftDuration * clip.speed;

      const rightClip: TimelineClip = deepClone(clip);
      rightId = generateId('clip');
      rightClip.id = rightId;
      rightClip.startSec = splitAtSec;
      rightClip.durationSec = rightDuration;
      rightClip.sourceInSec = splitSourceSec;
      rightClip.sourceOutSec = origSourceOut;
      rightClip.transitionIn = undefined;
      rightClip.fadeInSec = undefined;

      clip.durationSec = leftDuration;
      clip.sourceOutSec = splitSourceSec;
      clip.transitionOut = undefined;
      clip.fadeOutSec = undefined;
      leftId = clip.id;

      track.clips.push(rightClip);
      reclampTrackTransitions(track);
    });

    const foundLeft = timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === leftId)!;
    const foundRight = timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === rightId)!;
    return { leftClip: foundLeft, rightClip: foundRight, timeline };
  }

  public moveClip(
    clipId: string,
    params: { startSec: number; targetTrackId?: string }
  ): TimelineProject {
    return this.commit((draft) => {
      const { track, clip, index } = this.findClip(draft, clipId);
      this.assertNotLocked(track);

      const targetTrack =
        params.targetTrackId && params.targetTrackId !== track.id
          ? this.findTrack(draft, params.targetTrackId)
          : track;
      this.assertNotLocked(targetTrack);

      clip.startSec = Math.max(0, params.startSec);
      if (targetTrack.id !== track.id) {
        track.clips.splice(index, 1);
        clip.trackId = targetTrack.id;
        targetTrack.clips.push(clip);
        reclampTrackTransitions(track);
      }
      reclampTrackTransitions(targetTrack);
    });
  }

  public reorderClip(trackId: string, clipId: string, newIndex: number): TimelineProject {
    return this.commit((draft) => {
      const track = this.findTrack(draft, trackId);
      this.assertNotLocked(track);
      sortTrackClips(track);

      const curIdx = track.clips.findIndex((c) => c.id === clipId);
      if (curIdx < 0) {
        throw new TimelineError('CLIP_NOT_FOUND', `Clip "${clipId}" not found on track "${trackId}"`);
      }

      const minStart = track.clips.length > 0 ? Math.min(...track.clips.map((c) => c.startSec)) : 0;
      const [moved] = track.clips.splice(curIdx, 1);
      const targetIdx = clamp(Math.round(newIndex), 0, track.clips.length);
      track.clips.splice(targetIdx, 0, moved!);

      let cursor = minStart;
      for (const c of track.clips) {
        c.startSec = cursor;
        cursor += c.durationSec;
      }
      reclampTrackTransitions(track);
    });
  }

  public slipClip(
    clipId: string,
    deltaSourceSec: number,
    mediaDurationSec?: number
  ): TimelineProject {
    return this.commit((draft) => {
      const { track, clip } = this.findClip(draft, clipId);
      this.assertNotLocked(track);

      const curSourceOut = effectiveSourceOut(clip);
      const sourceSpan = curSourceOut - clip.sourceInSec;
      const mediaDur =
        mediaDurationSec ?? (clip.assetId ? this.assetDurations.get(clip.assetId) : undefined);

      const minDelta = -clip.sourceInSec;
      const maxDelta =
        mediaDur !== undefined ? Math.max(0, mediaDur - curSourceOut) : Number.POSITIVE_INFINITY;
      const clampedDelta = clamp(deltaSourceSec, minDelta, maxDelta);

      clip.sourceInSec = Math.max(0, clip.sourceInSec + clampedDelta);
      clip.sourceOutSec = clip.sourceInSec + sourceSpan;
    });
  }

  public duplicateClip(
    clipId: string,
    options?: { startSec?: number; targetTrackId?: string }
  ): { duplicatedClip: TimelineClip; timeline: TimelineProject } {
    let dupId = '';
    const timeline = this.commit((draft) => {
      const { track, clip } = this.findClip(draft, clipId);
      const targetTrack =
        options?.targetTrackId && options.targetTrackId !== track.id
          ? this.findTrack(draft, options.targetTrackId)
          : track;
      this.assertNotLocked(targetTrack);

      const copy = deepClone(clip);
      dupId = generateId('clip');
      copy.id = dupId;
      copy.trackId = targetTrack.id;
      copy.startSec = Math.max(0, options?.startSec ?? clip.startSec + clip.durationSec);
      targetTrack.clips.push(copy);
      reclampTrackTransitions(targetTrack);
    });

    const duplicatedClip = timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === dupId)!;
    return { duplicatedClip, timeline };
  }

  public deleteClip(clipId: string, options?: { ripple?: boolean }): TimelineProject {
    return this.commit((draft) => {
      const { track, clip, index } = this.findClip(draft, clipId);
      this.assertNotLocked(track);

      const removedStart = clip.startSec;
      const removedDuration = clip.durationSec;
      track.clips.splice(index, 1);

      if (options?.ripple) {
        for (const remaining of track.clips) {
          if (remaining.startSec >= removedStart - 1e-6) {
            remaining.startSec = Math.max(0, remaining.startSec - removedDuration);
          }
        }
      }
      reclampTrackTransitions(track);
    });
  }

  public setClipSpeed(clipId: string, speed: number): TimelineProject {
    return this.commit((draft) => {
      if (!Number.isFinite(speed) || speed < 0.25 || speed > 4.0) {
        throw new TimelineError('INVALID_SPEED', `Speed must be between 0.25 and 4.0, got ${speed}`);
      }
      const { track, clip } = this.findClip(draft, clipId);
      this.assertNotLocked(track);

      const sourceSpan = effectiveSourceOut(clip) - clip.sourceInSec;
      clip.speed = speed;
      clip.sourceOutSec = clip.sourceInSec + sourceSpan;
      clip.durationSec = Math.max(MIN_CLIP_DURATION_SEC, sourceSpan / speed);
      reclampTrackTransitions(track);
    });
  }

  public setTransition(
    clipId: string,
    edge: 'in' | 'out',
    transition: ClipTransition
  ): TimelineProject {
    return this.commit((draft) => {
      const parsed = ClipTransitionSchema.parse(transition);
      const { track, clip } = this.findClip(draft, clipId);
      this.assertNotLocked(track);
      sortTrackClips(track);

      const idx = track.clips.findIndex((c) => c.id === clipId);
      let finalTrans: ClipTransition;
      if (parsed.type === 'cut') {
        finalTrans = { type: 'cut', durationSec: 0 };
      } else {
        const neighbor = edge === 'in' ? track.clips[idx - 1] : track.clips[idx + 1];
        const maxDur = neighbor
          ? Math.min(clip.durationSec, neighbor.durationSec) / 2
          : clip.durationSec / 2;
        finalTrans = {
          type: parsed.type,
          durationSec: Math.max(0, Math.min(parsed.durationSec, maxDur)),
        };
      }

      if (edge === 'in') {
        clip.transitionIn = finalTrans;
      } else {
        clip.transitionOut = finalTrans;
      }
    });
  }

  public addOverlay(
    trackId: string,
    params: {
      startSec: number;
      durationSec: number;
      overlay: ClipOverlay;
      label?: string;
      id?: string;
    }
  ): TimelineProject {
    const overlay = ClipOverlaySchema.parse(params.overlay);
    return this.addClip(trackId, {
      id: params.id,
      label: params.label ?? overlay.text.slice(0, 40),
      startSec: params.startSec,
      durationSec: params.durationSec,
      sourceInSec: 0,
      sourceOutSec: params.durationSec,
      speed: 1.0,
      overlay,
    });
  }

  public updateOverlay(clipId: string, overlay: ClipOverlay): TimelineProject {
    return this.commit((draft) => {
      const parsed = ClipOverlaySchema.parse(overlay);
      const { track, clip } = this.findClip(draft, clipId);
      this.assertNotLocked(track);
      clip.overlay = parsed;
    });
  }

  public addMarker(marker: Omit<TimelineMarker, 'id'> & { id?: string }): TimelineProject {
    return this.commit((draft) => {
      const parsed = TimelineMarkerSchema.parse({
        ...marker,
        id: marker.id ?? generateId('mkr'),
      });
      draft.markers.push(parsed);
    });
  }

  public removeMarker(markerId: string): TimelineProject {
    return this.commit((draft) => {
      const idx = draft.markers.findIndex((m) => m.id === markerId);
      if (idx < 0) {
        throw new TimelineError('MARKER_NOT_FOUND', `Marker not found: ${markerId}`);
      }
      draft.markers.splice(idx, 1);
    });
  }

  public autoAssembleFromShots(
    shots: readonly Shot[],
    assetsByShotId?: Record<string, AssetRecord>
  ): TimelineProject {
    return this.commit((draft) => {
      let videoTrack = draft.tracks.find((t) => t.kind === 'video');
      if (!videoTrack) {
        videoTrack = TimelineTrackSchema.parse({
          id: 'v1',
          name: 'Video 1',
          kind: 'video',
          clips: [],
        });
        draft.tracks.unshift(videoTrack);
      }
      this.assertNotLocked(videoTrack);

      let cursor = videoTrack.clips.reduce(
        (maxEnd, c) => Math.max(maxEnd, c.startSec + c.durationSec),
        0
      );

      for (const shot of shots) {
        const asset = assetsByShotId?.[shot.shotId];
        const durationSec = Math.max(
          MIN_CLIP_DURATION_SEC,
          asset?.durationSec ?? (shot.durationSec > 0 ? shot.durationSec : 4)
        );
        const clip = TimelineClipSchema.parse({
          id: generateId('clip'),
          trackId: videoTrack.id,
          shotId: shot.shotId,
          assetId: asset?.assetId,
          label: shot.title ?? shot.shotCode,
          startSec: cursor,
          durationSec,
          sourceInSec: 0,
          sourceOutSec: durationSec,
          speed: 1.0,
        });
        videoTrack.clips.push(clip);
        cursor += durationSec;
      }
    });
  }

  public applyOperation(
    op: TimelineEditOperation,
    context?: { shots?: readonly Shot[]; assetsByShotId?: Record<string, AssetRecord> }
  ): TimelineProject {
    switch (op.op) {
      case 'add_clip':
        return this.addClip(op.trackId, op.clip);
      case 'trim_clip':
        return this.trimClip(op.clipId, {
          startSec: op.startSec,
          durationSec: op.durationSec,
          sourceInSec: op.sourceInSec,
          sourceOutSec: op.sourceOutSec,
        });
      case 'split_clip':
        return this.splitClip(op.clipId, op.splitAtSec).timeline;
      case 'move_clip':
        return this.moveClip(op.clipId, {
          startSec: op.startSec,
          targetTrackId: op.targetTrackId,
        });
      case 'slip_clip':
        return this.slipClip(op.clipId, op.deltaSourceSec);
      case 'delete_clip':
        return this.deleteClip(op.clipId);
      case 'set_speed':
        return this.setClipSpeed(op.clipId, op.speed);
      case 'set_transition':
        return this.setTransition(op.clipId, op.edge, op.transition);
      case 'add_overlay':
        return this.addOverlay(op.trackId, {
          startSec: op.startSec,
          durationSec: op.durationSec,
          overlay: op.overlay,
        });
      case 'update_overlay':
        return this.updateOverlay(op.clipId, op.overlay);
      case 'add_track':
        return this.addTrack(op.track);
      case 'remove_track':
        return this.removeTrack(op.trackId);
      case 'update_track':
        return this.updateTrack(op.trackId, op.patch);
      case 'add_marker':
        return this.addMarker(op.marker);
      case 'remove_marker':
        return this.removeMarker(op.markerId);
      case 'auto_assemble_from_shots': {
        const allShots = context?.shots ?? [];
        const selected =
          op.shotIds && op.shotIds.length > 0
            ? allShots.filter((s) => op.shotIds!.includes(s.shotId))
            : allShots;
        return this.autoAssembleFromShots(selected, context?.assetsByShotId);
      }
      default:
        throw new TimelineError(
          'INVALID_OPERATION',
          `Unsupported timeline operation: ${String((op as { op?: unknown }).op)}`
        );
    }
  }

  public applyToolCall(input: EditTimelineToolCallInput): EditTimelineToolCallResult {
    const payload = input.payload ?? {};
    let timeline: TimelineProject;

    switch (input.operation) {
      case 'undo':
        timeline = this.undo();
        break;
      case 'redo':
        timeline = this.redo();
        break;
      case 'add_track': {
        const track = (payload.track ?? payload) as Partial<TimelineTrack> &
          Pick<TimelineTrack, 'name' | 'kind'>;
        timeline = this.addTrack({
          ...track,
          id: track.id ?? input.trackId,
        });
        break;
      }
      case 'remove_track': {
        const trackId = input.trackId ?? (payload.trackId as string);
        timeline = this.removeTrack(trackId);
        break;
      }
      case 'update_track': {
        const trackId = input.trackId ?? (payload.trackId as string);
        const patch = (payload.patch ?? payload) as UpdateTrackPatch;
        timeline = this.updateTrack(trackId, patch);
        break;
      }
      case 'add_clip': {
        const trackId = input.trackId ?? (payload.trackId as string);
        const clip = (payload.clip ?? payload) as Omit<Partial<TimelineClip>, 'trackId'> & {
          startSec: number;
          durationSec: number;
        };
        timeline = this.addClip(trackId, clip);
        break;
      }
      case 'trim_clip': {
        const clipId = input.clipId ?? (payload.clipId as string);
        timeline = this.trimClip(clipId, payload as TrimClipParams);
        break;
      }
      case 'split_clip': {
        const clipId = input.clipId ?? (payload.clipId as string);
        const splitAtSec = Number(payload.splitAtSec ?? payload.timeSec);
        timeline = this.splitClip(clipId, splitAtSec).timeline;
        break;
      }
      case 'move_clip': {
        const clipId = input.clipId ?? (payload.clipId as string);
        timeline = this.moveClip(clipId, {
          startSec: Number(payload.startSec),
          targetTrackId: (payload.targetTrackId ?? input.trackId) as string | undefined,
        });
        break;
      }
      case 'slip_clip': {
        const clipId = input.clipId ?? (payload.clipId as string);
        timeline = this.slipClip(
          clipId,
          Number(payload.deltaSourceSec),
          typeof payload.mediaDurationSec === 'number' ? payload.mediaDurationSec : undefined
        );
        break;
      }
      case 'delete_clip': {
        const clipId = input.clipId ?? (payload.clipId as string);
        timeline = this.deleteClip(clipId, { ripple: payload.ripple === true });
        break;
      }
      case 'duplicate_clip': {
        const clipId = input.clipId ?? (payload.clipId as string);
        timeline = this.duplicateClip(clipId, {
          startSec: typeof payload.startSec === 'number' ? payload.startSec : undefined,
          targetTrackId: (payload.targetTrackId ?? input.trackId) as string | undefined,
        }).timeline;
        break;
      }
      case 'reorder_clip': {
        const trackId = input.trackId ?? (payload.trackId as string);
        const clipId = input.clipId ?? (payload.clipId as string);
        timeline = this.reorderClip(trackId, clipId, Number(payload.newIndex));
        break;
      }
      case 'set_speed': {
        const clipId = input.clipId ?? (payload.clipId as string);
        timeline = this.setClipSpeed(clipId, Number(payload.speed));
        break;
      }
      case 'set_transition': {
        const clipId = input.clipId ?? (payload.clipId as string);
        const edge = (payload.edge === 'out' ? 'out' : 'in') as 'in' | 'out';
        const transition = (payload.transition ?? {
          type: payload.type,
          durationSec: payload.durationSec,
        }) as ClipTransition;
        timeline = this.setTransition(clipId, edge, transition);
        break;
      }
      case 'add_overlay': {
        const trackId = input.trackId ?? (payload.trackId as string);
        timeline = this.addOverlay(trackId, {
          startSec: Number(payload.startSec ?? 0),
          durationSec: Number(payload.durationSec ?? 2),
          overlay: (payload.overlay ?? payload) as ClipOverlay,
          label: typeof payload.label === 'string' ? payload.label : undefined,
        });
        break;
      }
      case 'update_overlay': {
        const clipId = input.clipId ?? (payload.clipId as string);
        timeline = this.updateOverlay(clipId, (payload.overlay ?? payload) as ClipOverlay);
        break;
      }
      case 'add_marker': {
        timeline = this.addMarker(
          (payload.marker ?? payload) as Omit<TimelineMarker, 'id'> & { id?: string }
        );
        break;
      }
      case 'remove_marker': {
        const markerId =
          (typeof payload.markerId === 'string' && payload.markerId.trim()) ||
          (typeof payload.id === 'string' && payload.id.trim()) ||
          '';
        if (!markerId) {
          throw new TimelineError(
            'INVALID_OPERATION',
            'remove_marker requires a non-empty "markerId" or "id"'
          );
        }
        timeline = this.removeMarker(markerId);
        break;
      }
      default:
        throw new TimelineError(
          'INVALID_OPERATION',
          `Unsupported edit_timeline operation: ${String(input.operation)}`
        );
    }

    return {
      timeline,
      appliedOperation: input.operation,
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
    };
  }
}
