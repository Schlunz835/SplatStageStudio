import {
  framesToUs,
  secToUs,
  snapDurationUsToFps,
  snapUsToFps,
  type TimelineFps,
  type TimeUs,
} from './time.js';

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number]; // [x, y, z, w]
export type Mat4Tuple = [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
];

export const SCHEMA_VERSION = '1.0.0';

export type AudioCategory = 'speech' | 'music' | 'ambient' | 'sfx';
export type ClockBehavior = 'pause' | 'continue' | 'waypoint';
export type NavigationMode = 'walk' | 'click' | 'orbit' | 'look';
export type PositionInterpolation = 'linear' | 'catmull-rom-centripetal' | 'cubic-bezier' | 'hold';
export type RotationInterpolation = 'slerp' | 'squad';
export type TransitionType = 'cut' | 'crossfade' | 'match-dissolve' | 'fade-black';
export type TransitionCurve = 'linear' | 'smoothstep' | 'ease-in-out';
export type ExportProfileName = 'mobile' | 'standard' | 'high';

export interface CameraCalibration {
  focalLengthMm: number;
  sensorWidthMm: number;
  sensorHeightMm: number;
  principalPointOffset?: Vec2;
  k1?: number;
}

export type VideoAssetMime = 'video/mp4' | 'video/webm' | 'image/jpeg' | 'image/png' | 'image/webp';

export function isImageAssetMime(mime?: string): boolean {
  return Boolean(mime && mime.startsWith('image/'));
}

export interface VideoAsset {
  id: string;
  name?: string;
  src: string;
  mime: VideoAssetMime;
  durationUs: TimeUs;
  width: number;
  height: number;
  fps: number;
  hasAudio?: boolean;
  undistorted?: boolean;
  cameraCalibration?: CameraCalibration;
}

export interface AudioEnvelopePoint {
  tRelUs: TimeUs;
  gainDb: number;
}

export interface AudioAsset {
  id: string;
  name?: string;
  src: string;
  mime: 'audio/mp4' | 'audio/mpeg' | 'audio/wav';
  category: AudioCategory;
  durationUs: TimeUs;
  language?: string;
  loudnessLufs?: number;
  sentenceBoundariesUs?: TimeUs[];
  loopRangeUs?: [TimeUs, TimeUs];
  duckingDbUnderSpeech?: number;
}

export interface SplatLodRef {
  src: string;
  splatCount: number;
  shDegree: 0 | 1 | 2 | 3;
  byteLength?: number;
}

export interface SplatAsset {
  id: string;
  name?: string;
  format: 'sog' | 'spz' | 'ply' | 'splat' | 'ksplat' | 'rad';
  /** Non-destructive 4x4 alignment matrix (column-major, +Y up, 1 unit = 1 m) */
  alignmentMatrix4x4: Mat4Tuple;
  lods: {
    lite: SplatLodRef;
    high?: SplatLodRef;
  };
  variants: string[];
  variantSources?: Record<string, SplatLodRef>;
  boundsMin?: Vec3;
  boundsMax?: Vec3;
  minimapImage?: string;
  minimapWorldRect?: { minX: number; minZ: number; maxX: number; maxZ: number };
  floorplanImage?: string;
  heightSliceY?: number;
}

export interface SubtitleCue {
  startUs: TimeUs;
  endUs: TimeUs;
  text: string;
}

export interface SubtitleTrack {
  language: string;
  label: string;
  src: string;
  cues?: SubtitleCue[];
}

export interface ColorMatch {
  exposureEv: number;
  whiteBalanceK: number;
  tint?: number;
  contrast: number;
  saturation: number;
  gamma?: number;
}

export interface CameraKeyframe {
  id?: string;
  tRelUs: TimeUs;
  pos: Vec3;
  rotQuat: Quat;
  lookAt?: Vec3;
  fovVerticalDeg: number;
  sensorWidthMm: number;
  sensorHeightMm?: number;
  focalMm: number;
  nearClip?: number;
  farClip?: number;
  isMatchCut?: boolean;
  easingOut?: [number, number, number, number];
  bezierHandleIn?: Vec3;
  bezierHandleOut?: Vec3;
}

export interface CameraPath {
  positionInterpolation: PositionInterpolation;
  rotationInterpolation: RotationInterpolation;
  constantSpeed: boolean;
  keyframes: CameraKeyframe[];
}

export interface VisualClip {
  id: string;
  kind: 'video' | '3dgs';
  assetId: string;
  variant?: string;
  startUs: TimeUs;
  endUs: TimeUs;
  inUs?: TimeUs;
  k1Undistort?: number;
  posterRef?: string;
  fallbackVideoRef?: string;
  colorMatch?: ColorMatch;
  cameraPath?: CameraPath;
}

export interface OverlayClip {
  id: string;
  title: string;
  subtitle?: string;
  startUs: TimeUs;
  endUs: TimeUs;
  position?: 'bottom-left' | 'bottom-center' | 'top-left';
}

export type SplatTransitionEffect =
  | 'dissolve'
  | 'radial-edges'
  | 'splat-fly-in'
  | 'depth-lidar'
  | 'point-cloud-bloom'
  | 'monochrome-topdown'
  | 'cyan-shockwave'
  | 'animus-materialize';

export const SPLAT_TRANSITION_EFFECT_OPTIONS: Array<{ value: SplatTransitionEffect; label: string }> = [
  { value: 'animus-materialize', label: '⚡ Animus-Materialisierung (Aufbau → Cyan-Welle)' },
  { value: 'cyan-shockwave', label: '💠 Cyan-Schockwelle (Monochrom → Farbe)' },
  { value: 'monochrome-topdown', label: '❄ Monochrom-Aufbau (Oben → Unten)' },
  { value: 'radial-edges', label: '✨ Fokus-Welle & Kanten-Scan' },
  { value: 'splat-fly-in', label: '🌀 3D-Splats fliegen ein' },
  { value: 'depth-lidar', label: '📡 Tiefen-Scan (LiDAR)' },
  { value: 'point-cloud-bloom', label: '☁ Punktwolke → Fläche' },
  { value: 'dissolve', label: 'Klassische Blende' },
];

export interface TransitionSpec {
  id: string;
  type: TransitionType;
  effect?: SplatTransitionEffect;
  fromClipId: string;
  toClipId: string;
  startUs: TimeUs;
  durationUs: TimeUs;
  curve: TransitionCurve;
  cameraMoveDelayUs?: TimeUs;
  frameOpenAfterUs?: TimeUs;
  matchErrorPx?: number;
  matchCalibrated?: boolean;
}

export interface AudioClip {
  id: string;
  assetId: string;
  startUs: TimeUs;
  endUs: TimeUs;
  inUs?: TimeUs;
  gainDb?: number;
  fadeInUs?: TimeUs;
  fadeOutUs?: TimeUs;
  volumeEnvelopes?: AudioEnvelopePoint[];
}

export interface InteractionZone {
  id: string;
  segmentId: string;
  startUs: TimeUs;
  endUs: TimeUs;
  freeModeAllowed: boolean;
  clockBehavior: ClockBehavior;
  navigationMode: NavigationMode;
  autoReturnAfterInactivityUs: TimeUs;
  walkableAreaId: string;
}

export interface Chapter {
  id: string;
  title: string;
  timeUs: TimeUs;
  is3D: boolean;
}

export interface WalkableArea {
  id: string;
  splatId: string;
  defaultEyeHeightM: number;
  minHeightM: number;
  maxHeightM: number;
  pitchLimitDeg: [number, number];
  outerPolygonXZ: Vec2[];
  holesXZ?: Vec2[][];
}

export interface Hotspot {
  id: string;
  splatId: string;
  position: Vec3;
  title: string;
  body: string;
  facts?: string[];
  action?: {
    type: 'openUrl' | 'gotoChapter';
    label: string;
    url?: string;
    chapterId?: string;
  };
  visibleInGuided: boolean;
  visibleInFree: boolean;
  startUs?: TimeUs;
  endUs?: TimeUs;
}

export interface PointOfInterest {
  id: string;
  title: string;
  splatId: string;
  position: Vec3;
  rotationQuat: Quat;
  focalMm: number;
}

export interface SpvManifest {
  $schema?: string;
  schemaVersion: string;
  project: {
    id: string;
    title: string;
    createdAt?: string;
    generator?: string;
    durationUs: TimeUs;
    fps: TimelineFps;
    aspectRatio: '16:9' | '9:16' | '4:5';
    coordinateSystem: {
      handedness: 'right';
      up: '+Y';
      unit: 'meters';
    };
    defaultLanguage: string;
    availableLanguages?: string[];
    branding?: {
      primaryColor?: string;
      contactCta?: { label: string; url: string };
    };
  };
  exportProfile: {
    name: ExportProfileName;
    targetFps: number;
    liteBudgetSplats: number;
    highBudgetSplats: number;
  };
  /** Optional mapping of asset path prefix (e.g. `splats/room_01/`) -> `.spvchunk` filename for 10-20 room modular delivery */
  chunks?: Record<string, string>;
  assets: {
    videos: Record<string, VideoAsset>;
    audio: Record<string, AudioAsset>;
    splats: Record<string, SplatAsset>;
    fallbackVideos: Record<string, string>;
    posters: Record<string, string>;
    subtitles?: Record<string, SubtitleTrack>;
  };
  timeline: {
    chapters: Chapter[];
    visualTrack: VisualClip[];
    overlayTrack?: OverlayClip[];
    transitions: TransitionSpec[];
    audioTrack: AudioClip[];
    interactionZones: InteractionZone[];
  };
  spatialInteraction: {
    walkableAreas: WalkableArea[];
    hotspots?: Hotspot[];
    pointsOfInterest?: PointOfInterest[];
  };
}

export interface SpvIndexEntry {
  offset: number;
  length: number;
  crc32: string;
  sha256?: string;
}

export interface SpvIndex {
  magic: 'SPV1';
  schemaVersion: string;
  manifestOffset: number;
  manifestLength: number;
  entries: Record<string, SpvIndexEntry>;
}

export interface SprojProject {
  projectFileVersion: string;
  manifest: SpvManifest;
  privacyChecklistConfirmed: boolean;
  sourcePaths: Record<string, string>;
  updatedAt: string;
}

export interface ManifestValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export function validateManifest(data: unknown): ManifestValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!data || typeof data !== 'object') {
    return { valid: false, errors: ['Manifest ist kein gültiges Objekt.'], warnings };
  }

  const m = data as Partial<SpvManifest>;
  if (!m.schemaVersion || typeof m.schemaVersion !== 'string') {
    errors.push('Pflichtfeld `schemaVersion` fehlt.');
  } else {
    const parts = m.schemaVersion.split('.').map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
      errors.push(`Ungültige SemVer schemaVersion: ${m.schemaVersion}`);
    } else if (parts[0] > 1) {
      errors.push(`Diese Datei benötigt eine neuere Player-Version (schemaVersion ${m.schemaVersion}).`);
    } else if (parts[1] > 0) {
      warnings.push(`Neuere Minor-Version ${m.schemaVersion}: Unbekannte optionale Felder werden ignoriert.`);
    }
  }

  if (!m.project || typeof m.project.durationUs !== 'number' || m.project.durationUs <= 0) {
    errors.push('`project.durationUs` muss eine positive Ganzzahl (Mikrosekunden) sein.');
  }

  if (!m.assets || !m.assets.splats || !m.assets.videos || !m.assets.audio) {
    errors.push('`assets` (videos, audio, splats) ist unvollständig.');
  }

  if (!m.timeline || !Array.isArray(m.timeline.visualTrack)) {
    errors.push('`timeline.visualTrack` fehlt.');
  } else {
    for (const clip of m.timeline.visualTrack) {
      if (clip.endUs <= clip.startUs) {
        errors.push(`Visual-Clip "${clip.id}" hat ungültige Zeitspanne (endUs <= startUs).`);
      }
      if (clip.kind === 'video' && m.assets?.videos && !m.assets.videos[clip.assetId]) {
        errors.push(`Video-Asset "${clip.assetId}" für Clip "${clip.id}" fehlt.`);
      }
      if (clip.kind === '3dgs' && m.assets?.splats && !m.assets.splats[clip.assetId]) {
        errors.push(`Splat-Asset "${clip.assetId}" für Clip "${clip.id}" fehlt.`);
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export const IDENTITY_MAT4: Mat4Tuple = [
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
];

/** 180° rotation around X converting COLMAP/OpenCV (+Y down, +Z fwd) scans to OpenGL/glTF (+Y up, -Z fwd) */
export const COLMAP_TO_GL_MAT4: Mat4Tuple = [
  1, 0, 0, 0,
  0, -1, 0, 0,
  0, 0, -1, 0,
  0, 0, 0, 1,
];

export function parseWebVtt(text: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  const cleaned = text.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return cues;
  const blocks = cleaned.split(/\r?\n\r?\n+/);
  for (const block of blocks) {
    const lines = block
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim());
    const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;
    const [rawA, rawB] = lines[timeLineIdx].split('-->').map((s) => s.trim().split(/\s+/)[0]);
    const parseTs = (ts: string): TimeUs => {
      const normalized = ts.replace(',', '.');
      const parts = normalized.split(':').map(Number);
      if (parts.some((n) => !Number.isFinite(n))) return 0;
      const sec =
        parts.length === 3
          ? parts[0] * 3600 + parts[1] * 60 + parts[2]
          : parts.length === 2
            ? parts[0] * 60 + parts[1]
            : parts[0];
      return secToUs(Math.max(0, sec));
    };
    const startUs = parseTs(rawA);
    const endUs = parseTs(rawB);
    const body = lines
      .slice(timeLineIdx + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (body && endUs > startUs) {
      cues.push({ startUs, endUs, text: body });
    }
  }
  return cues;
}

export const DEFAULT_COLOR_MATCH: ColorMatch = {
  exposureEv: 0,
  whiteBalanceK: 5500,
  tint: 0,
  contrast: 1,
  saturation: 1,
  gamma: 1,
};

export function snapManifestTimelineToFps(manifest: SpvManifest): void {
  const fps = manifest.project.fps;
  const minDur = framesToUs(1, fps);

  manifest.project.durationUs = snapDurationUsToFps(manifest.project.durationUs, fps, 1);

  for (const clip of manifest.timeline.visualTrack) {
    clip.startUs = Math.max(0, snapUsToFps(clip.startUs, fps));
    clip.endUs = Math.max(clip.startUs + minDur, snapUsToFps(clip.endUs, fps));
    if (clip.inUs !== undefined) clip.inUs = Math.max(0, snapUsToFps(clip.inUs, fps));
    if (clip.cameraPath?.keyframes) {
      for (const kf of clip.cameraPath.keyframes) {
        kf.tRelUs = Math.max(0, snapUsToFps(kf.tRelUs, fps));
      }
    }
    manifest.project.durationUs = Math.max(manifest.project.durationUs, clip.endUs);
  }

  for (const ac of manifest.timeline.audioTrack) {
    ac.startUs = Math.max(0, snapUsToFps(ac.startUs, fps));
    ac.endUs = Math.max(ac.startUs + minDur, snapUsToFps(ac.endUs, fps));
    if (ac.fadeInUs !== undefined) ac.fadeInUs = Math.max(0, snapUsToFps(ac.fadeInUs, fps));
    if (ac.fadeOutUs !== undefined) ac.fadeOutUs = Math.max(0, snapUsToFps(ac.fadeOutUs, fps));
    manifest.project.durationUs = Math.max(manifest.project.durationUs, ac.endUs);
  }

  for (const tr of manifest.timeline.transitions) {
    tr.startUs = Math.max(0, snapUsToFps(tr.startUs, fps));
    tr.durationUs = snapDurationUsToFps(tr.durationUs, fps, 1);
    if (tr.cameraMoveDelayUs !== undefined) {
      tr.cameraMoveDelayUs = Math.max(0, snapUsToFps(tr.cameraMoveDelayUs, fps));
    }
    if (tr.frameOpenAfterUs !== undefined) {
      tr.frameOpenAfterUs = Math.max(0, snapUsToFps(tr.frameOpenAfterUs, fps));
    }
  }

  if (manifest.timeline.overlayTrack) {
    for (const ov of manifest.timeline.overlayTrack) {
      ov.startUs = Math.max(0, snapUsToFps(ov.startUs, fps));
      ov.endUs = Math.max(ov.startUs + minDur, snapUsToFps(ov.endUs, fps));
      manifest.project.durationUs = Math.max(manifest.project.durationUs, ov.endUs);
    }
  }

  for (const iz of manifest.timeline.interactionZones) {
    iz.startUs = Math.max(0, snapUsToFps(iz.startUs, fps));
    iz.endUs = Math.max(iz.startUs + minDur, snapUsToFps(iz.endUs, fps));
    iz.autoReturnAfterInactivityUs = Math.max(0, snapUsToFps(iz.autoReturnAfterInactivityUs, fps));
    manifest.project.durationUs = Math.max(manifest.project.durationUs, iz.endUs);
  }

  for (const ch of manifest.timeline.chapters) {
    ch.timeUs = Math.max(0, snapUsToFps(ch.timeUs, fps));
  }
}

export function createEmptyProject(title = 'Neues SplatStage-Projekt'): SprojProject {
  const manifest: SpvManifest = {
    schemaVersion: SCHEMA_VERSION,
    project: {
      id: `proj_${Date.now()}`,
      title,
      createdAt: new Date().toISOString(),
      generator: 'SplatStage Studio 1.0.0',
      durationUs: secToUs(30),
      fps: 30,
      aspectRatio: '16:9',
      coordinateSystem: { handedness: 'right', up: '+Y', unit: 'meters' },
      defaultLanguage: 'de',
      availableLanguages: ['de'],
      branding: {
        primaryColor: '#FF6B00',
        contactCta: { label: 'Besichtigung anfragen', url: '#kontakt' },
      },
    },
    exportProfile: {
      name: 'standard',
      targetFps: 30,
      liteBudgetSplats: 210_000,
      highBudgetSplats: 620_000,
    },
    assets: {
      videos: {},
      audio: {},
      splats: {},
      fallbackVideos: {},
      posters: {},
      subtitles: {},
    },
    timeline: {
      chapters: [],
      visualTrack: [],
      overlayTrack: [],
      transitions: [],
      audioTrack: [],
      interactionZones: [],
    },
    spatialInteraction: {
      walkableAreas: [],
      hotspots: [],
      pointsOfInterest: [],
    },
  };

  return {
    projectFileVersion: SCHEMA_VERSION,
    manifest,
    privacyChecklistConfirmed: false,
    sourcePaths: {},
    updatedAt: new Date().toISOString(),
  };
}
