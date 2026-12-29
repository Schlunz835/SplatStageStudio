import {
  DEFAULT_COLOR_MATCH,
  type AudioClip,
  type Chapter,
  type ColorMatch,
  type Hotspot,
  type InteractionZone,
  type OverlayClip,
  type SplatTransitionEffect,
  type SpvManifest,
  type SubtitleCue,
  type TransitionSpec,
  type VisualClip,
} from './schema.js';
import { evaluateCameraPath, smoothstep, type EvaluatedCameraPose } from './math.js';
import type { TimeUs } from './time.js';

export interface ActiveAudioState {
  clip: AudioClip;
  category: 'speech' | 'music' | 'ambient' | 'sfx';
  linearGain: number;
  mediaTimeUs: TimeUs;
}

export interface FrameState {
  timeUs: TimeUs;
  activeVideoClip: VisualClip | null;
  activeVideoTimeUs: TimeUs;
  activeSplatClip: VisualClip | null;
  activeSplatId: string | null;
  activeTransition: TransitionSpec | null;
  /** 0 = pure video, 1 = pure 3DGS */
  splatWeight: number;
  /** Active GPU 3DGS particle/edge transition effect */
  transitionEffect: SplatTransitionEffect;
  /** 0 = start of effect (video side), 1 = fully materialized 3DGS */
  transitionProgress: number;
  /** 0 = normal, 1 = solid black (used for `fade-black` transitions) */
  fadeBlackWeight: number;
  /** Opens 16:9 letterbox to full 9:16 mobile viewport after match transition */
  frameOpenProgress: number;
  cameraPose: EvaluatedCameraPose | null;
  colorMatch: ColorMatch;
  activeZone: InteractionZone | null;
  activeChapter: Chapter | null;
  activeOverlays: OverlayClip[];
  activeSubtitles: SubtitleCue[];
  activeHotspots: Hotspot[];
  activeAudio: ActiveAudioState[];
  isSpeechActive: boolean;
}

function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

function evalAudioEnvelopeDb(clip: AudioClip, tRelUs: TimeUs): number {
  let db = clip.gainDb ?? 0;
  if (clip.volumeEnvelopes && clip.volumeEnvelopes.length > 0) {
    const pts = [...clip.volumeEnvelopes].sort((a, b) => a.tRelUs - b.tRelUs);
    if (tRelUs <= pts[0].tRelUs) {
      db += pts[0].gainDb;
    } else if (tRelUs >= pts[pts.length - 1].tRelUs) {
      db += pts[pts.length - 1].gainDb;
    } else {
      for (let i = 0; i < pts.length - 1; i++) {
        if (tRelUs >= pts[i].tRelUs && tRelUs <= pts[i + 1].tRelUs) {
          const frac = (tRelUs - pts[i].tRelUs) / Math.max(1, pts[i + 1].tRelUs - pts[i].tRelUs);
          db += pts[i].gainDb + (pts[i + 1].gainDb - pts[i].gainDb) * frac;
          break;
        }
      }
    }
  }
  return db;
}

export interface EvaluateOptions {
  language?: string;
  isFreeMode?: boolean;
}

export function evaluateTimeline(
  manifest: SpvManifest,
  rawTimeUs: TimeUs,
  options: EvaluateOptions = {},
): FrameState {
  const timeUs = Math.max(0, Math.min(manifest.project.durationUs, Math.round(rawTimeUs)));
  const isFreeMode = options.isFreeMode ?? false;
  const lang = options.language ?? manifest.project.defaultLanguage;

  const activeVideos = manifest.timeline.visualTrack.filter(
    (c) => c.kind === 'video' && timeUs >= c.startUs && timeUs <= c.endUs,
  );
  const activeSplats = manifest.timeline.visualTrack.filter(
    (c) => c.kind === '3dgs' && timeUs >= c.startUs && timeUs <= c.endUs,
  );

  const activeVideoClip = activeVideos[0] ?? null;
  let activeSplatClip = activeSplats[0] ?? null;

  const activeVideoTimeUs = activeVideoClip
    ? (activeVideoClip.inUs ?? 0) + (timeUs - activeVideoClip.startUs)
    : 0;

  const activeTransition =
    manifest.timeline.transitions.find(
      (tr) => timeUs >= tr.startUs && timeUs <= tr.startUs + tr.durationUs,
    ) ?? null;

  let splatWeight = activeSplatClip && !activeVideoClip ? 1 : 0;
  let transitionEffect: SplatTransitionEffect = 'dissolve';
  let transitionProgress = 1;
  let fadeBlackWeight = 0;
  let frameOpenProgress = activeSplatClip && !activeVideoClip ? 1 : 0;

  if (activeTransition) {
    const rawT = Math.max(0, Math.min(1, (timeUs - activeTransition.startUs) / Math.max(1, activeTransition.durationUs)));
    const weight =
      activeTransition.curve === 'linear'
        ? rawT
        : activeTransition.curve === 'ease-in-out'
          ? rawT < 0.5
            ? 4 * rawT * rawT * rawT
            : 1 - Math.pow(-2 * rawT + 2, 3) / 2
          : smoothstep(rawT);

    const toClip = manifest.timeline.visualTrack.find((c) => c.id === activeTransition.toClipId);
    const fromClip = manifest.timeline.visualTrack.find((c) => c.id === activeTransition.fromClipId);

    if (activeTransition.type === 'fade-black') {
      // Dip smoothly to black at midpoint (rawT = 0.5), switch source at midpoint, fade back in
      fadeBlackWeight = rawT < 0.5 ? smoothstep(rawT * 2) : smoothstep((1 - rawT) * 2);
      if (toClip?.kind === '3dgs' && fromClip?.kind === 'video') {
        splatWeight = rawT >= 0.5 ? 1 : 0;
        frameOpenProgress = rawT >= 0.5 ? smoothstep((rawT - 0.5) * 2) : 0;
      } else if (toClip?.kind === 'video' && fromClip?.kind === '3dgs') {
        splatWeight = rawT < 0.5 ? 1 : 0;
        frameOpenProgress = rawT < 0.5 ? 1 : 0;
      }
    } else if (toClip?.kind === '3dgs' && fromClip?.kind === 'video') {
      splatWeight = activeTransition.type === 'cut' ? (rawT >= 0.5 ? 1 : 0) : weight;
      if (activeTransition.type !== 'cut') {
        transitionEffect = activeTransition.effect ?? 'dissolve';
        transitionProgress = weight;
      }
      // Keep 16:9 letterbox intact during the match-dissolve so perspective lines align on 9:16 mobile
      frameOpenProgress = 0;
    } else if (toClip?.kind === 'video' && fromClip?.kind === '3dgs') {
      splatWeight = activeTransition.type === 'cut' ? (rawT < 0.5 ? 1 : 0) : 1 - weight;
      if (activeTransition.type !== 'cut') {
        transitionEffect = activeTransition.effect ?? 'dissolve';
        transitionProgress = 1 - weight;
      }
      frameOpenProgress = 1 - weight;
    } else if (toClip?.kind === '3dgs' && fromClip?.kind === '3dgs') {
      if (activeTransition.type !== 'cut') {
        const eff = activeTransition.effect ?? 'dissolve';
        if (eff !== 'dissolve') {
          activeSplatClip = toClip;
          splatWeight = 1;
          transitionEffect = eff;
          transitionProgress = weight;
        }
      }
    }
  }

  // Smooth continuous 9:16 mobile frame opening AFTER the incoming video->3dgs transition finishes
  if (activeSplatClip && !activeTransition) {
    const incomingMatch = manifest.timeline.transitions.find(
      (tr) => tr.toClipId === activeSplatClip.id && tr.type === 'match-dissolve',
    );
    if (incomingMatch) {
      const trEnd = incomingMatch.startUs + incomingMatch.durationUs;
      const openDur = Math.max(250_000, incomingMatch.frameOpenAfterUs ?? 500_000);
      if (timeUs < trEnd) {
        frameOpenProgress = 0;
      } else if (timeUs < trEnd + openDur) {
        frameOpenProgress = smoothstep((timeUs - trEnd) / openDur);
      } else {
        frameOpenProgress = 1;
      }
    }
  }

  let cameraPose: EvaluatedCameraPose | null = null;
  if (activeSplatClip?.cameraPath) {
    let relUs = timeUs - activeSplatClip.startUs;
    // Always apply incoming cameraMoveDelayUs across the ENTIRE 3DGS clip so there is zero jump after the transition ends!
    const incomingDelayTr = manifest.timeline.transitions.find(
      (tr) => tr.toClipId === activeSplatClip.id && (tr.cameraMoveDelayUs ?? 0) > 0,
    );
    if (incomingDelayTr?.cameraMoveDelayUs) {
      relUs = Math.max(0, relUs - incomingDelayTr.cameraMoveDelayUs);
    }
    cameraPose = evaluateCameraPath(activeSplatClip.cameraPath, relUs);
  }

  const colorMatch: ColorMatch = activeSplatClip?.colorMatch ?? DEFAULT_COLOR_MATCH;

  const activeZone =
    manifest.timeline.interactionZones.find(
      (z) => timeUs >= z.startUs && timeUs <= z.endUs,
    ) ?? null;

  const sortedChapters = [...manifest.timeline.chapters].sort((a, b) => a.timeUs - b.timeUs);
  let activeChapter: Chapter | null = null;
  for (const ch of sortedChapters) {
    if (ch.timeUs <= timeUs) activeChapter = ch;
    else break;
  }

  const activeOverlays = (manifest.timeline.overlayTrack ?? []).filter(
    (ov) => timeUs >= ov.startUs && timeUs <= ov.endUs,
  );

  const subTrack = manifest.assets.subtitles?.[lang];
  const activeSubtitles = (subTrack?.cues ?? []).filter(
    (cue) => timeUs >= cue.startUs && timeUs <= cue.endUs,
  );

  const activeHotspots = (manifest.spatialInteraction.hotspots ?? []).filter((hs) => {
    if (activeSplatClip && hs.splatId !== activeSplatClip.assetId) return false;
    if (isFreeMode) return hs.visibleInFree;
    if (!hs.visibleInGuided) return false;
    if (hs.startUs !== undefined && timeUs < hs.startUs) return false;
    if (hs.endUs !== undefined && timeUs > hs.endUs) return false;
    return true;
  });

  // Audio evaluation including fades, volume envelopes, and automatic ducking under speech
  const rawAudio = manifest.timeline.audioTrack
    .filter((ac) => timeUs >= ac.startUs && timeUs <= ac.endUs)
    .map((ac) => {
      const asset = manifest.assets.audio[ac.assetId];
      const category = asset?.category ?? 'ambient';
      const tRelUs = timeUs - ac.startUs;
      const clipDur = Math.max(1, ac.endUs - ac.startUs);
      let gain = dbToLinear(evalAudioEnvelopeDb(ac, tRelUs));

      if (ac.fadeInUs && tRelUs < ac.fadeInUs) {
        gain *= Math.max(0, tRelUs / ac.fadeInUs);
      }
      const remUs = clipDur - tRelUs;
      if (ac.fadeOutUs && remUs < ac.fadeOutUs) {
        gain *= Math.max(0, remUs / ac.fadeOutUs);
      }

      return {
        clip: ac,
        asset,
        category,
        linearGain: gain,
        mediaTimeUs: (ac.inUs ?? 0) + tRelUs,
      };
    });

  const isSpeechActive = rawAudio.some((a) => a.category === 'speech' && a.linearGain > 0.01);

  const activeAudio: ActiveAudioState[] = rawAudio.map((a) => {
    let finalGain = a.linearGain;
    if (isSpeechActive && a.category === 'music') {
      const duckDb = a.asset?.duckingDbUnderSpeech ?? -12;
      finalGain *= dbToLinear(duckDb);
    }
    return {
      clip: a.clip,
      category: a.category,
      linearGain: finalGain,
      mediaTimeUs: a.mediaTimeUs,
    };
  });

  return {
    timeUs,
    activeVideoClip,
    activeVideoTimeUs,
    activeSplatClip,
    activeSplatId: activeSplatClip?.assetId ?? null,
    activeTransition,
    splatWeight,
    transitionEffect,
    transitionProgress,
    fadeBlackWeight,
    frameOpenProgress,
    cameraPose,
    colorMatch,
    activeZone,
    activeChapter,
    activeOverlays,
    activeSubtitles,
    activeHotspots,
    activeAudio,
    isSpeechActive,
  };
}
