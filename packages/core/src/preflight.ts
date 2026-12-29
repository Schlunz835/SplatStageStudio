import { computePathDynamics } from './math.js';
import { validateManifest, type SprojProject } from './schema.js';

export interface PreflightIssue {
  id: string;
  severity: 'blocker' | 'warning';
  code: string;
  message: string;
  targetClipId?: string;
  targetTimeUs?: number;
  targetWorkspace?: 'scene' | 'cut' | 'export';
}

export interface PreflightResult {
  passed: boolean;
  blockers: PreflightIssue[];
  warnings: PreflightIssue[];
}

export interface PreflightCheckOptions {
  availableAssetIds?: Set<string>;
  estimatedBytes?: number;
  profileLimitBytes?: number;
}

const PROFILE_DEFAULT_LIMITS: Record<string, number> = {
  mobile: 150 * 1024 * 1024,
  standard: 260 * 1024 * 1024,
  high: 600 * 1024 * 1024,
};

export function runPreflight(
  project: SprojProject,
  opts: PreflightCheckOptions = {},
): PreflightResult {
  const { manifest } = project;
  const blockers: PreflightIssue[] = [];
  const warnings: PreflightIssue[] = [];

  const schemaCheck = validateManifest(manifest);
  for (const err of schemaCheck.errors) {
    blockers.push({
      id: `schema_${blockers.length}`,
      severity: 'blocker',
      code: 'SCHEMA_INVALID',
      message: err,
    });
  }

  if (manifest.timeline.visualTrack.length === 0) {
    blockers.push({
      id: 'empty_timeline',
      severity: 'blocker',
      code: 'EMPTY_TIMELINE',
      message: 'Die Timeline enthält noch keine Video- oder 3DGS-Clips.',
    });
  }

  for (const clip of manifest.timeline.visualTrack) {
    if (opts.availableAssetIds && !opts.availableAssetIds.has(clip.assetId)) {
      blockers.push({
        id: `missing_${clip.id}`,
        severity: 'blocker',
        code: 'MISSING_ASSET',
        message: `Medium "${clip.assetId}" für Clip "${clip.id}" ist offline oder fehlt.`,
        targetClipId: clip.id,
        targetTimeUs: clip.startUs,
      });
    }

    if (clip.kind === '3dgs') {
      const kfs = clip.cameraPath?.keyframes ?? [];
      if (kfs.length === 0) {
        blockers.push({
          id: `nokf_${clip.id}`,
          severity: 'blocker',
          code: 'NO_CAMERA_KEYFRAME',
          message: `3DGS-Segment "${clip.id}" besitzt keinen Kamera-Keyframe.`,
          targetClipId: clip.id,
          targetTimeUs: clip.startUs,
        });
      } else if (clip.cameraPath) {
        const dyn = computePathDynamics(clip.cameraPath);
        if (dyn.warnings.length > 0) {
          warnings.push({
            id: `speed_${clip.id}`,
            severity: 'warning',
            code: 'CAMERA_TOO_FAST',
            message: `Kamerapfad in "${clip.id}" überschreitet Komfortgrenze (max ${dyn.maxSpeedMs.toFixed(2)} m/s, ${dyn.maxAngularDegS.toFixed(0)} °/s).`,
            targetClipId: clip.id,
            targetTimeUs: clip.startUs + dyn.warnings[0].tRelUs,
          });
        }
      }

      if (!manifest.assets.fallbackVideos[clip.id]) {
        warnings.push({
          id: `nofb_${clip.id}`,
          severity: 'warning',
          code: 'NO_FALLBACK_VIDEO',
          message: `Für 3D-Segment "${clip.id}" ist noch kein 720p-Fallback-Video hinterlegt (wird beim Server-Export generiert).`,
          targetClipId: clip.id,
          targetTimeUs: clip.startUs,
        });
      }
    }
  }

  for (const tr of manifest.timeline.transitions) {
    if (tr.type === 'match-dissolve') {
      if (!tr.matchCalibrated && tr.matchErrorPx === undefined) {
        blockers.push({
          id: `match_uncal_${tr.id}`,
          severity: 'blocker',
          code: 'MATCH_NOT_CALIBRATED',
          message: `Match-Cut-Übergang "${tr.id}" wurde noch nicht im Match-Werkzeug kalibriert.`,
          targetTimeUs: tr.startUs,
        });
      } else if (tr.matchErrorPx !== undefined && tr.matchErrorPx > 2.0) {
        warnings.push({
          id: `match_err_${tr.id}`,
          severity: 'warning',
          code: 'MATCH_ERROR_HIGH',
          message: `Match-Abweichung (${tr.matchErrorPx.toFixed(1)} px) liegt über dem Zielwert < 2.0 px.`,
          targetTimeUs: tr.startUs,
        });
      }
    }
  }

  for (const iz of manifest.timeline.interactionZones) {
    if (iz.freeModeAllowed) {
      const hasArea = manifest.spatialInteraction.walkableAreas.some(
        (wa) => wa.id === iz.walkableAreaId && wa.outerPolygonXZ.length >= 3,
      );
      if (!hasArea) {
        warnings.push({
          id: `nowalk_${iz.id}`,
          severity: 'warning',
          code: 'MISSING_WALKABLE_AREA',
          message: `Free Mode in Zone "${iz.id}" erlaubt, aber kein begehbares Polygon definiert.`,
          targetTimeUs: iz.startUs,
          targetWorkspace: 'scene',
        });
      }
    }
  }

  const hasSpeech = Object.values(manifest.assets.audio).some((a) => a.category === 'speech');
  const hasSubtitles =
    manifest.assets.subtitles && Object.keys(manifest.assets.subtitles).length > 0;
  if (hasSpeech && !hasSubtitles) {
    warnings.push({
      id: 'no_subtitles',
      severity: 'warning',
      code: 'MISSING_SUBTITLES',
      message: 'Sprachspur vorhanden, aber keine WebVTT-Untertitel hinterlegt.',
    });
  }

  if (!project.privacyChecklistConfirmed) {
    warnings.push({
      id: 'privacy_unconfirmed',
      severity: 'warning',
      code: 'PRIVACY_UNCONFIRMED',
      message: 'Datenschutz-Checkliste (leerer Raum, keine Gesichter/Whiteboards im Scan) noch nicht bestätigt.',
    });
  }

  const limit =
    opts.profileLimitBytes ??
    PROFILE_DEFAULT_LIMITS[manifest.exportProfile.name] ??
    PROFILE_DEFAULT_LIMITS.standard;
  if (opts.estimatedBytes !== undefined && opts.estimatedBytes > limit) {
    warnings.push({
      id: 'size_limit',
      severity: 'warning',
      code: 'SIZE_OVER_PROFILE',
      message: `Geschätzte Größe (${(opts.estimatedBytes / (1024 * 1024)).toFixed(0)} MB) überschreitet das Profil-Budget (${(limit / (1024 * 1024)).toFixed(0)} MB).`,
    });
  }

  return {
    passed: blockers.length === 0,
    blockers,
    warnings,
  };
}
