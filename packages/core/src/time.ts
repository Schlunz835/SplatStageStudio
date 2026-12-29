/**
 * Integer microseconds (`1_000_000` = 1 second).
 * Prevents rounding drift when mixing 24/25/30/50/60 fps video, audio, and keyframes.
 */
export type TimeUs = number;

export type TimelineFps = 24 | 25 | 30 | 50 | 60;

export const US_PER_SEC = 1_000_000;

export function secToUs(sec: number): TimeUs {
  if (!Number.isFinite(sec)) return 0;
  return Math.round(sec * US_PER_SEC);
}

export function usToSec(us: TimeUs): number {
  if (!Number.isFinite(us)) return 0;
  return us / US_PER_SEC;
}

export function clampUs(us: TimeUs, minUs: TimeUs, maxUs: TimeUs): TimeUs {
  return Math.max(minUs, Math.min(maxUs, Math.round(us)));
}

export function snapUsToFps(us: TimeUs, fps: TimelineFps): TimeUs {
  const frameDuration = US_PER_SEC / fps;
  const frameIndex = Math.round(us / frameDuration);
  return Math.round(frameIndex * frameDuration);
}

export function frameDurationUs(fps: TimelineFps): TimeUs {
  return Math.round(US_PER_SEC / fps);
}

export function usToFrames(us: TimeUs, fps: TimelineFps): number {
  return Math.round((us * fps) / US_PER_SEC);
}

export function framesToUs(frames: number, fps: TimelineFps): TimeUs {
  return Math.round((Math.round(frames) * US_PER_SEC) / fps);
}

export function snapDurationUsToFps(us: TimeUs, fps: TimelineFps, minFrames = 1): TimeUs {
  return Math.max(framesToUs(minFrames, fps), snapUsToFps(us, fps));
}

export function formatTimecode(us: TimeUs, fps: TimelineFps = 30): string {
  const safeUs = Math.max(0, Math.round(us));
  const totalSeconds = Math.floor(safeUs / US_PER_SEC);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  const remUs = safeUs - totalSeconds * US_PER_SEC;
  const frame = Math.min(fps - 1, Math.floor((remUs * fps) / US_PER_SEC));
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}:${String(frame).padStart(2, '0')}`;
}

export function formatDurationShort(us: TimeUs): string {
  const sec = Math.max(0, usToSec(us));
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  return `${mins}:${rem.toFixed(1).padStart(4, '0')}`;
}
