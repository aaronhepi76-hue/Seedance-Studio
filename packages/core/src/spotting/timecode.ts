export const FRAMES_PER_SECOND = 24;
export const FRAMES_PER_MINUTE = 24 * 60; // 1440
export const FRAMES_PER_HOUR = 24 * 3600; // 86400

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Converts a non-negative integer frame count to 24fps SMPTE Non-Drop-Frame timecode (HH:MM:SS:FF).
 */
export function framesToTimecode(frames: number, fps = FRAMES_PER_SECOND): string {
  if (!Number.isInteger(frames) || !Number.isFinite(frames) || frames < 0) {
    throw new RangeError(`Frame count must be a non-negative integer, received ${frames}`);
  }
  if (!Number.isInteger(fps) || fps <= 0) {
    throw new RangeError(`FPS must be a positive integer, received ${fps}`);
  }
  const ff = frames % fps;
  const totalSec = Math.floor(frames / fps);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}:${pad2(ff)}`;
}

/**
 * Parses a SMPTE NDF timecode string (HH:MM:SS:FF) into an exact integer frame count.
 * Rejects invalid frame numbers (e.g. FF >= 24 at 24fps).
 */
export function timecodeToFrames(tc: string, fps = FRAMES_PER_SECOND): number {
  const match = tc.trim().match(/^(\d{2,}):([0-5]\d):([0-5]\d):(\d{2})$/);
  if (!match) {
    throw new RangeError(`Invalid SMPTE timecode format "${tc}" (expected HH:MM:SS:FF)`);
  }
  const hh = Number.parseInt(match[1]!, 10);
  const mm = Number.parseInt(match[2]!, 10);
  const ss = Number.parseInt(match[3]!, 10);
  const ff = Number.parseInt(match[4]!, 10);
  if (ff < 0 || ff >= fps) {
    throw new RangeError(
      `Invalid frame field "${ff}" in timecode "${tc}" for ${fps}fps (must be 0..${fps - 1})`
    );
  }
  return (hh * 3600 + mm * 60 + ss) * fps + ff;
}

export function secondsToFrames(seconds: number, fps = FRAMES_PER_SECOND): number {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(`Seconds must be a non-negative finite number, received ${seconds}`);
  }
  return Math.round(seconds * fps);
}

export function framesToSeconds(frames: number, fps = FRAMES_PER_SECOND): number {
  if (!Number.isInteger(frames) || frames < 0) {
    throw new RangeError(`Frame count must be a non-negative integer, received ${frames}`);
  }
  return frames / fps;
}

export function secondsToTimecode(seconds: number, fps = FRAMES_PER_SECOND): string {
  return framesToTimecode(secondsToFrames(seconds, fps), fps);
}

export function timecodeToSeconds(tc: string, fps = FRAMES_PER_SECOND): number {
  return framesToSeconds(timecodeToFrames(tc, fps), fps);
}

export function addFrames(tc: string, deltaFrames: number, fps = FRAMES_PER_SECOND): string {
  const base = timecodeToFrames(tc, fps);
  const next = base + deltaFrames;
  if (next < 0) {
    throw new RangeError(`Resulting frame count (${next}) cannot be negative`);
  }
  return framesToTimecode(next, fps);
}

export function diffFrames(tcIn: string, tcOut: string, fps = FRAMES_PER_SECOND): number {
  return timecodeToFrames(tcOut, fps) - timecodeToFrames(tcIn, fps);
}

/**
 * Checks whether an audio event lands within ±toleranceFrames (default ±2 frames = ±83.33ms at 24fps).
 */
export function isWithinSyncTolerance(
  actualFrame: number,
  targetFrame: number,
  toleranceFrames = 2
): boolean {
  return Math.abs(actualFrame - targetFrame) <= toleranceFrames;
}
