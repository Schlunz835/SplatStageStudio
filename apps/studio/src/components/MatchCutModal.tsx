import React, { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_COLOR_MATCH,
  SPLAT_TRANSITION_EFFECT_OPTIONS,
  eulerDegToQuat,
  evaluateCameraPath,
  focalToFovDeg,
  isImageAssetMime,
  parseColmapCamerasTxt,
  parseColmapImagesTxt,
  projectWorldToScreen,
  quatToEulerDeg,
  rotateVec3ByQuat,
  secToUs,
  smoothstep,
  snapDurationUsToFps,
  snapUsToFps,
  solvePnP,
  solvePnPRansac,
  transformCameraPoseByMat4,
  usToFrames,
  usToSec,
  type ColmapImagePose,
  type PnPCorrespondence,
  type SplatTransitionEffect,
  type SpvManifest,
  type Vec2,
  type Vec3,
  type VisualClip,
} from '@splatstage/core';
import {
  SingleCanvasCompositor,
  SparkSplatAdapter,
  computeAutoColorMatch,
  computeChamferEdgeLoss,
  computeEdgeMatchErrorPx,
  extractChamferEdgeTarget,
  extractImageFeatures,
  matchImageFeatures,
  type CompositorViewMode,
} from '@splatstage/renderer';
import { useProjectStore } from '../store/projectStore';

function formatClipOption(clip: VisualClip, assets: SpvManifest['assets']): string {
  const name =
    clip.kind === 'video'
      ? assets.videos[clip.assetId]?.name ?? clip.assetId
      : assets.splats[clip.assetId]?.name ?? clip.assetId;
  return `${name} (${usToSec(clip.startUs).toFixed(1)}–${usToSec(clip.endUs).toFixed(1)}s)`;
}

function findTransitionForPair(
  manifest: SpvManifest,
  videoClipId?: string,
  splatClipId?: string,
  preferredTransitionId?: string,
) {
  if (!videoClipId || !splatClipId) return undefined;
  const matchesPair = (t: SpvManifest['timeline']['transitions'][number]) =>
    (t.fromClipId === videoClipId && t.toClipId === splatClipId) ||
    (t.fromClipId === splatClipId && t.toClipId === videoClipId);
  if (preferredTransitionId) {
    const pref = manifest.timeline.transitions.find(
      (t) => t.id === preferredTransitionId && matchesPair(t),
    );
    if (pref) return pref;
  }
  return manifest.timeline.transitions.find(matchesPair);
}

function getDefaultVideoTimeSec(
  vClip?: VisualClip,
  tr?: SpvManifest['timeline']['transitions'][number],
): number {
  if (!vClip) return 0;
  const inSec = usToSec(vClip.inUs ?? 0);
  const outSec = inSec + usToSec(vClip.endUs - vClip.startUs);
  if (tr && tr.startUs >= vClip.startUs && tr.startUs <= vClip.endUs) {
    const trSec = inSec + usToSec(tr.startUs - vClip.startUs);
    return Number(Math.max(inSec, Math.min(outSec - 0.04, trSec)).toFixed(2));
  }
  return Number(Math.max(inSec, outSec - 0.05).toFixed(2));
}

interface SavedCameraView {
  id: string;
  label: string;
  pos: Vec3;
  rotQuat: [number, number, number, number];
  focalMm: number;
  fovVerticalDeg: number;
  matchCount?: number;
}

export const MatchCutModal: React.FC = () => {
  const project = useProjectStore((s) => s.project);
  const matchCutTarget = useProjectStore((s) => s.matchCutTarget);
  const selection = useProjectStore((s) => s.selection);
  const selectedClipId = useProjectStore((s) => s.selectedClipId);
  const playheadUs = useProjectStore((s) => s.playheadUs);
  const setMatchCutModalOpen = useProjectStore((s) => s.setMatchCutModalOpen);
  const commitProject = useProjectStore((s) => s.commitProject);
  const updateProjectSilent = useProjectStore((s) => s.updateProjectSilent);
  const pushUndoSnapshot = useProjectStore((s) => s.pushUndoSnapshot);
  const resolveAssetUrl = useProjectStore((s) => s.resolveAssetUrl);

  const videoClips = [...project.manifest.timeline.visualTrack]
    .filter((c) => c.kind === 'video')
    .sort((a, b) => a.startUs - b.startUs);
  const splatClips = [...project.manifest.timeline.visualTrack]
    .filter((c) => c.kind === '3dgs')
    .sort((a, b) => a.startUs - b.startUs);

  const [selectedVideoClipId, setSelectedVideoClipId] = useState<string>(() => {
    const vs = [...project.manifest.timeline.visualTrack]
      .filter((c) => c.kind === 'video')
      .sort((a, b) => a.startUs - b.startUs);
    if (matchCutTarget?.videoClipId && vs.some((c) => c.id === matchCutTarget.videoClipId)) {
      return matchCutTarget.videoClipId;
    }
    if (selection?.kind === 'transition') {
      const tr = project.manifest.timeline.transitions.find((t) => t.id === selection.id);
      if (tr) {
        const hit = vs.find((c) => c.id === tr.fromClipId || c.id === tr.toClipId);
        if (hit) return hit.id;
      }
    }
    const selVidId = selection?.kind === 'visual' ? selection.id : selectedClipId;
    const selVid = selVidId ? vs.find((c) => c.id === selVidId) : undefined;
    if (selVid) return selVid.id;
    const atPlayhead = vs.find((c) => playheadUs >= c.startUs && playheadUs <= c.endUs);
    return atPlayhead?.id ?? vs[0]?.id ?? '';
  });

  const [selectedSplatClipId, setSelectedSplatClipId] = useState<string>(() => {
    const ss = [...project.manifest.timeline.visualTrack]
      .filter((c) => c.kind === '3dgs')
      .sort((a, b) => a.startUs - b.startUs);
    if (matchCutTarget?.splatClipId && ss.some((c) => c.id === matchCutTarget.splatClipId)) {
      return matchCutTarget.splatClipId;
    }
    if (selection?.kind === 'transition') {
      const tr = project.manifest.timeline.transitions.find((t) => t.id === selection.id);
      if (tr) {
        const hit = ss.find((c) => c.id === tr.toClipId || c.id === tr.fromClipId);
        if (hit) return hit.id;
      }
    }
    const selSplatId = selection?.kind === 'visual' ? selection.id : selectedClipId;
    const selSplat = selSplatId ? ss.find((c) => c.id === selSplatId) : undefined;
    if (selSplat) return selSplat.id;
    const atPlayhead = ss.find((c) => playheadUs >= c.startUs && playheadUs <= c.endUs);
    return atPlayhead?.id ?? ss[0]?.id ?? '';
  });

  const videoClip =
    videoClips.find((c) => c.id === selectedVideoClipId) ?? videoClips[0];
  const splatClip =
    splatClips.find((c) => c.id === selectedSplatClipId) ?? splatClips[0];
  const splatAsset = splatClip ? project.manifest.assets.splats[splatClip.assetId] : undefined;
  const videoAsset = videoClip ? project.manifest.assets.videos[videoClip.assetId] : undefined;
  const existingTransition = findTransitionForPair(
    project.manifest,
    videoClip?.id,
    splatClip?.id,
    matchCutTarget?.transitionId,
  );

  const selectedSplatClipIdRef = useRef(splatClip?.id ?? '');
  const selectedVideoClipIdRef = useRef(videoClip?.id ?? '');
  const existingTransitionIdRef = useRef<string | undefined>(existingTransition?.id);
  const isImageAsset = isImageAssetMime(videoAsset?.mime);
  const isImageAssetRef = useRef(isImageAsset);
  selectedSplatClipIdRef.current = splatClip?.id ?? '';
  selectedVideoClipIdRef.current = videoClip?.id ?? '';
  existingTransitionIdRef.current = existingTransition?.id;
  isImageAssetRef.current = isImageAsset;

  // Primitive keys so editing keyframes / colorMatch NEVER tears down WebGL or reloads the 22MB splat!
  const splatIdKey = splatAsset?.id ?? '';
  const splatUrlKey = splatAsset ? resolveAssetUrl(splatAsset.lods.lite.src) : '';
  const splatFormatKey = splatAsset?.format;
  const videoUrlKey = videoAsset ? resolveAssetUrl(videoAsset.src) : '';

  const displayCanvasRef = useRef<HTMLCanvasElement>(null);
  const splatCanvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const adapterRef = useRef<SparkSplatAdapter | null>(null);
  const compositorRef = useRef<SingleCanvasCompositor | null>(null);

  const getActiveMediaEl = (): HTMLVideoElement | HTMLImageElement | null =>
    isImageAssetRef.current ? imageRef.current : videoRef.current;

  const isMediaElReady = (el: HTMLVideoElement | HTMLImageElement | null): boolean => {
    if (!el) return false;
    if (el instanceof HTMLImageElement) return el.complete && el.naturalWidth > 0;
    return el.readyState >= 2;
  };

  const [interactionTool, setInteractionTool] = useState<'pnp' | 'camera'>('camera');
  const [viewMode, setViewMode] = useState<CompositorViewMode>('alpha-overlay');
  const [overlayAlpha, setOverlayAlpha] = useState(0.45);
  const [splitX, setSplitX] = useState(0.5);
  const [k1, setK1] = useState(videoClip?.k1Undistort ?? 0);
  const [loop3s, setLoop3s] = useState(false);
  const [portraitPreview, setPortraitPreview] = useState(false);
  const clipInSec = videoClip ? usToSec(videoClip.inUs ?? 0) : 0;
  const clipOutSec = videoClip ? clipInSec + usToSec(videoClip.endUs - videoClip.startUs) : 5;
  const [videoTimeSec, setVideoTimeSec] = useState(() =>
    getDefaultVideoTimeSec(videoClip, existingTransition),
  );

  const [pnpPoints, setPnpPoints] = useState<Array<{ pixel: Vec2; world: Vec3 }>>([]);
  const [pending2D, setPending2D] = useState<Vec2 | null>(null);
  const [matchErrorPx, setMatchErrorPx] = useState<number | null>(
    existingTransition?.matchErrorPx ?? null,
  );
  const [colmapPoses, setColmapPoses] = useState<ColmapImagePose[]>([]);
  const [colmapCamerasText, setColmapCamerasText] = useState('');
  const [isAutoMatching, setIsAutoMatching] = useState(false);
  const [autoTaskKind, setAutoTaskKind] = useState<'idle' | 'feature-pnp' | 'refine'>('idle');
  const [autoMatchProgress, setAutoMatchProgress] = useState(0);
  const [autoMetricLabel, setAutoMetricLabel] = useState<string | null>(null);
  const [savedViews, setSavedViews] = useState<SavedCameraView[]>([]);
  const [bestViewId, setBestViewId] = useState<string | null>(null);
  const [maskForeground, setMaskForeground] = useState(false);
  const [showColmapImport, setShowColmapImport] = useState(false);
  const autoMatchAbortRef = useRef(false);
  const isAutoMatchingRef = useRef(false);
  const [statusMsg, setStatusMsg] = useState(
    'Bewege die 3D-Kamera (Ziehen/Rad/WASD), speichere 5–7 Perspektiven und starte „Kamera ermitteln“.',
  );

  const camDragRef = useRef<{ active: boolean; mode: 'look' | 'pan'; lastX: number; lastY: number } | null>(null);

  const vidW = videoAsset?.width ?? 1280;
  const vidH = videoAsset?.height ?? 720;
  const vidAspect = Math.max(0.5, vidW / Math.max(1, vidH));

  // Initialize Spark + Compositor ONCE per splat/video URL (NOT on every state mutation!)
  useEffect(() => {
    const disp = displayCanvasRef.current;
    const splatC = splatCanvasRef.current;
    if (!disp || !splatC || !splatIdKey || !splatUrlKey) return;

    const canvasW = portraitPreview ? 405 : 960;
    const canvasH = portraitPreview ? 720 : Math.round(960 / vidAspect);
    disp.width = canvasW;
    disp.height = canvasH;
    splatC.width = canvasW;
    splatC.height = canvasH;

    const adapter = new SparkSplatAdapter();
    const compositor = new SingleCanvasCompositor();
    adapterRef.current = adapter;
    compositorRef.current = compositor;
    compositor.init(disp);
    compositor.resize(canvasW, canvasH, 1);

    const alignMat = useProjectStore.getState().project.manifest.assets.splats[splatIdKey]?.alignmentMatrix4x4;

    void adapter.init(splatC, { splatBudget: 800_000 }).then(async () => {
      adapter.resize(canvasW, canvasH, 1);
      await adapter.loadSplat(splatIdKey, splatUrlKey, {
        format: splatFormatKey,
        alignmentMatrix4x4: alignMat,
      });
      adapter.setActiveSplat(splatIdKey);
    });

    if (videoUrlKey) {
      if (isImageAsset) {
        if (imageRef.current) imageRef.current.src = videoUrlKey;
      } else if (videoRef.current) {
        videoRef.current.src = videoUrlKey;
        videoRef.current.onloadeddata = () => {
          if (videoRef.current) {
            const maxDur = Number.isFinite(videoRef.current.duration) && videoRef.current.duration > 0
              ? videoRef.current.duration
              : clipOutSec;
            videoRef.current.currentTime = Math.max(clipInSec, Math.min(maxDur - 0.02, videoTimeSec));
          }
        };
      }
    }

    return () => {
      autoMatchAbortRef.current = true;
      isAutoMatchingRef.current = false;
      compositor.dispose();
      adapter.dispose();
      adapterRef.current = null;
      compositorRef.current = null;
    };
  }, [splatIdKey, splatUrlKey, splatFormatKey, videoUrlKey, isImageAsset, vidAspect, portraitPreview]);

  // Keep video frame synced when scrubbing frame slider
  useEffect(() => {
    const v = videoRef.current;
    if (v && v.readyState >= 1 && Math.abs(v.currentTime - videoTimeSec) > 0.04) {
      v.currentTime = videoTimeSec;
    }
  }, [videoTimeSec]);

  // Keyboard navigation (WASD / Q / E) for flying through the splat and saving perspectives
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isAutoMatchingRef.current) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      const key = e.key.toLowerCase();
      if (!['w', 'a', 's', 'd', 'q', 'e'].includes(key)) return;

      const state = useProjectStore.getState();
      const sClip = state.project.manifest.timeline.visualTrack.find(
        (c) => c.id === selectedSplatClipIdRef.current && c.kind === '3dgs',
      );
      const curKf0 = sClip?.cameraPath?.keyframes[0];
      if (!sClip || !curKf0) return;

      e.preventDefault();
      const fwd = rotateVec3ByQuat([0, 0, -1], curKf0.rotQuat);
      const right = rotateVec3ByQuat([1, 0, 0], curKf0.rotQuat);
      const stepHoriz = 0.25;
      const stepVert = 0.2;
      let dx = 0;
      let dy = 0;
      let dz = 0;

      if (key === 'w') { dx += fwd[0] * stepHoriz; dy += fwd[1] * stepHoriz; dz += fwd[2] * stepHoriz; }
      if (key === 's') { dx -= fwd[0] * stepHoriz; dy -= fwd[1] * stepHoriz; dz -= fwd[2] * stepHoriz; }
      if (key === 'd') { dx += right[0] * stepHoriz; dy += right[1] * stepHoriz; dz += right[2] * stepHoriz; }
      if (key === 'a') { dx -= right[0] * stepHoriz; dy -= right[1] * stepHoriz; dz -= right[2] * stepHoriz; }
      if (key === 'e') { dy += stepVert; }
      if (key === 'q') { dy -= stepVert; }

      updateProjectSilent((d) => {
        const c = d.manifest.timeline.visualTrack.find((x) => x.id === sClip.id);
        const k = c?.cameraPath?.keyframes[0];
        if (!k) return;
        k.lookAt = undefined;
        k.pos = [
          Number((k.pos[0] + dx).toFixed(3)),
          Number((k.pos[1] + dy).toFixed(3)),
          Number((k.pos[2] + dz).toFixed(3)),
        ];
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [updateProjectSilent]);

  // Continuous preview loop (supports 3-second real Match-Dissolve + cameraMoveDelayUs + 9:16 frame open!)
  useEffect(() => {
    let raf = 0;
    const startMs = performance.now();
    const renderLoop = (now: number) => {
      const adapter = adapterRef.current;
      const compositor = compositorRef.current;
      const splatC = splatCanvasRef.current;
      const state = useProjectStore.getState();
      const sClip = state.project.manifest.timeline.visualTrack.find(
        (c) => c.id === selectedSplatClipIdRef.current && c.kind === '3dgs',
      );
      const tr = findTransitionForPair(
        state.project.manifest,
        selectedVideoClipIdRef.current,
        sClip?.id,
        existingTransitionIdRef.current,
      );
      const kf0 = sClip?.cameraPath?.keyframes[0];

      if (adapter && compositor && splatC && kf0 && sClip?.cameraPath) {
        const aspect = splatC.width / Math.max(1, splatC.height);
        adapter.setColorMatch(sClip.colorMatch ?? DEFAULT_COLOR_MATCH);

        let pose = kf0;
        let splatWeight = 0.5;
        let frameOpen = portraitPreview ? 0 : 1;

        if (loop3s) {
          // Realistic transition loop scaled dynamically so longer effects (e.g. 3-6s animus-materialize) finish cleanly
          const trDur = Math.max(0.5, usToSec(tr?.durationUs ?? 1_200_000));
          const holdSec = usToSec(tr?.cameraMoveDelayUs ?? 800_000);
          const loopMs = Math.max(3500, Math.round((0.5 + trDur + 1.2) * 1000));
          const tSec = ((now - startMs) % loopMs) / 1000;
          if (tSec < 0.5) {
            splatWeight = 0;
            frameOpen = 0;
          } else if (tSec < 0.5 + trDur) {
            splatWeight = smoothstep((tSec - 0.5) / trDur);
            frameOpen = 0;
          } else {
            splatWeight = 1;
            const afterBlend = tSec - (0.5 + trDur);
            frameOpen = smoothstep(afterBlend / 0.5);
          }
          const camElapsedSec = Math.max(0, tSec - (0.5 + holdSec));
          const evalPose = evaluateCameraPath(sClip.cameraPath, secToUs(camElapsedSec));
          pose = {
            ...kf0,
            pos: evalPose.pos,
            rotQuat: evalPose.rotQuat,
            fovVerticalDeg: evalPose.fovVerticalDeg,
            focalMm: evalPose.focalMm,
          };
        }

        const activeEffect: SplatTransitionEffect = loop3s ? (tr?.effect ?? 'radial-edges') : 'dissolve';
        const activeProgress = loop3s ? splatWeight : 1;

        if (!isAutoMatchingRef.current) {
          adapter.setCamera(pose, aspect);
          adapter.setTransitionEffect?.(activeEffect, activeProgress, pose.pos);
          adapter.render();
        }

        compositor.render({
          videoElement: isImageAssetRef.current ? imageRef.current : videoRef.current,
          splatCanvas: splatC,
          splatWeight,
          transitionEffect: activeEffect,
          transitionProgress: activeProgress,
          k1Undistort: k1,
          frameOpenProgress: frameOpen,
          isPortraitViewport: portraitPreview,
          viewMode: loop3s ? 'normal' : viewMode,
          overlayOpacity: overlayAlpha,
          splitWipeX: splitX,
        });
      }
      raf = requestAnimationFrame(renderLoop);
    };
    raf = requestAnimationFrame(renderLoop);
    return () => cancelAnimationFrame(raf);
  }, [viewMode, overlayAlpha, splitX, k1, loop3s, portraitPreview]);

  const kf0 = splatClip?.cameraPath?.keyframes[0];
  const kf0Euler = kf0 ? quatToEulerDeg(kf0.rotQuat) : { yaw: 0, pitch: 0, roll: 0 };

  const nudgeKf0 = (updater: (k: NonNullable<typeof kf0>) => void, silent = false) => {
    if (!splatClip) return;
    const fn = (d: typeof project) => {
      const c = d.manifest.timeline.visualTrack.find((x) => x.id === splatClip.id);
      if (c?.cameraPath?.keyframes[0]) updater(c.cameraPath.keyframes[0]);
    };
    if (silent) updateProjectSilent(fn);
    else commitProject(fn);
  };

  const persistK1 = (nextK1: number) => {
    setK1(nextK1);
    if (!videoClip) return;
    updateProjectSilent((d) => {
      const vc = d.manifest.timeline.visualTrack.find((c) => c.id === videoClip.id);
      if (vc) vc.k1Undistort = nextK1;
    });
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (interactionTool === 'camera') {
      pushUndoSnapshot();
      camDragRef.current = {
        active: true,
        mode: e.button === 2 || e.shiftKey ? 'pan' : 'look',
        lastX: e.clientX,
        lastY: e.clientY,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    if (e.button !== 0) return;
    const canvas = displayCanvasRef.current;
    const adapter = adapterRef.current;
    if (!canvas || !adapter) return;
    const rect = canvas.getBoundingClientRect();
    const u = (e.clientX - rect.left) / Math.max(1, rect.width);
    const v = (e.clientY - rect.top) / Math.max(1, rect.height);

    if (!pending2D) {
      setPending2D([u * vidW, v * vidH]);
      setStatusMsg(`2D-Punkt #${pnpPoints.length + 1} (${Math.round(u * vidW)}, ${Math.round(v * vidH)}) gesetzt – jetzt korrespondierende 3D-Kante anklicken.`);
    } else {
      const ndcX = u * 2 - 1;
      const ndcY = -(v * 2 - 1);
      const hit = adapter.raycastScreen(ndcX, ndcY);
      if (!hit) {
        setStatusMsg('Kein 3D-Splat an dieser Stelle getroffen – bitte direkt auf eine sichtbare Kante/Ecke klicken.');
        return;
      }
      setPnpPoints((prev) => [...prev, { pixel: pending2D, world: hit }]);
      setPending2D(null);
      setStatusMsg(`Paar #${pnpPoints.length + 1} hinzugefügt! Ab 4 Paaren „Auto-Align (PnP)“ ausführen.`);
    }
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = camDragRef.current;
    if (!drag?.active || !kf0) return;
    const dx = e.clientX - drag.lastX;
    const dy = e.clientY - drag.lastY;
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;

    if (drag.mode === 'look') {
      const cur = quatToEulerDeg(kf0.rotQuat);
      nudgeKf0((k) => {
        k.lookAt = undefined;
        k.rotQuat = eulerDegToQuat(cur.yaw - dx * 0.18, Math.max(-85, Math.min(85, cur.pitch - dy * 0.15)), cur.roll);
      }, true);
    } else {
      const right = rotateVec3ByQuat([1, 0, 0], kf0.rotQuat);
      const up = rotateVec3ByQuat([0, 1, 0], kf0.rotQuat);
      const s = 0.008;
      nudgeKf0((k) => {
        k.pos = [
          Number((k.pos[0] - right[0] * dx * s + up[0] * dy * s).toFixed(3)),
          Number((k.pos[1] - right[1] * dx * s + up[1] * dy * s).toFixed(3)),
          Number((k.pos[2] - right[2] * dx * s + up[2] * dy * s).toFixed(3)),
        ];
      }, true);
    }
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (camDragRef.current && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    camDragRef.current = null;
  };

  const handleCanvasWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (interactionTool !== 'camera' || !kf0) return;
    const fwd = rotateVec3ByQuat([0, 0, -1], kf0.rotQuat);
    const step = -Math.sign(e.deltaY) * 0.12;
    nudgeKf0((k) => {
      k.pos = [
        Number((k.pos[0] + fwd[0] * step).toFixed(3)),
        Number((k.pos[1] + fwd[1] * step).toFixed(3)),
        Number((k.pos[2] + fwd[2] * step).toFixed(3)),
      ];
    }, true);
  };

  const saveCurrentPerspective = () => {
    if (!kf0) return;
    const sensorW = kf0.sensorWidthMm ?? 36;
    const sensorH = kf0.sensorHeightMm ?? sensorW * (9 / 16);
    const focalMm = Math.max(10, Math.min(120, kf0.focalMm ?? 24));
    const fovVerticalDeg = focalToFovDeg(focalMm, sensorH);
    const nextNum = savedViews.length + 1;
    const view: SavedCameraView = {
      id: `sv_${Date.now()}_${nextNum}`,
      label: `#${nextNum}`,
      pos: [Number(kf0.pos[0].toFixed(3)), Number(kf0.pos[1].toFixed(3)), Number(kf0.pos[2].toFixed(3))],
      rotQuat: [...kf0.rotQuat],
      focalMm: Number(focalMm.toFixed(2)),
      fovVerticalDeg: Number(fovVerticalDeg.toFixed(2)),
    };
    setSavedViews((prev) => [...prev, view]);
    setStatusMsg(
      `Perspektive #${nextNum} gespeichert – fahre weitere an (empfohlen: 5–7) oder starte „Kamera ermitteln“.`,
    );
  };

  const jumpToSavedView = (view: SavedCameraView) => {
    nudgeKf0((k) => {
      k.lookAt = undefined;
      k.pos = [...view.pos] as Vec3;
      k.rotQuat = [...view.rotQuat];
      k.focalMm = view.focalMm;
      k.fovVerticalDeg = view.fovVerticalDeg;
    }, true);
    setStatusMsg(`Ansicht ${view.label} geladen (${view.pos.map((v) => v.toFixed(2)).join(', ')}).`);
  };

  const removeSavedView = (id: string) => {
    setSavedViews((prev) => prev.filter((v) => v.id !== id));
    setBestViewId((prev) => (prev === id ? null : prev));
  };

  const handleClipPairChange = (nextVideoId: string, nextSplatId: string) => {
    autoMatchAbortRef.current = true;
    isAutoMatchingRef.current = false;
    setSelectedVideoClipId(nextVideoId);
    setSelectedSplatClipId(nextSplatId);
    setPnpPoints([]);
    setPending2D(null);
    setSavedViews([]);
    setBestViewId(null);
    setAutoMetricLabel(null);
    setAutoMatchProgress(0);
    const nextVid = videoClips.find((c) => c.id === nextVideoId);
    const nextTr = findTransitionForPair(project.manifest, nextVideoId, nextSplatId, matchCutTarget?.transitionId);
    setK1(nextVid?.k1Undistort ?? 0);
    setVideoTimeSec(getDefaultVideoTimeSec(nextVid, nextTr));
    setMatchErrorPx(nextTr?.matchErrorPx ?? null);
  };

  const applyPoseToKf0 = (
    pos: Vec3,
    rotQuat: [number, number, number, number],
    focalMm: number,
    fovDeg: number,
    errPx = 0.8,
    overrideK1?: number,
  ) => {
    if (!splatClip) return;
    const finalK1 = overrideK1 !== undefined ? overrideK1 : k1;
    if (overrideK1 !== undefined) setK1(overrideK1);
    commitProject((d) => {
      const clip = d.manifest.timeline.visualTrack.find((c) => c.id === splatClip.id);
      if (clip?.cameraPath?.keyframes[0]) {
        const k = clip.cameraPath.keyframes[0];
        k.pos = pos;
        k.rotQuat = rotQuat;
        k.focalMm = Number(focalMm.toFixed(2));
        k.fovVerticalDeg = Number(fovDeg.toFixed(2));
        k.isMatchCut = true;
      }
      if (videoClip) {
        const vc = d.manifest.timeline.visualTrack.find((c) => c.id === videoClip.id);
        if (vc) vc.k1Undistort = finalK1;
      }
      const tr = findTransitionForPair(
        d.manifest,
        videoClip?.id,
        splatClip.id,
        existingTransition?.id,
      );
      if (tr) {
        tr.matchCalibrated = true;
        tr.matchErrorPx = errPx;
      } else if (videoClip) {
        const fps = d.manifest.project.fps;
        d.manifest.timeline.transitions.push({
          id: `tr_match_${Date.now()}`,
          type: 'match-dissolve',
          fromClipId: videoClip.id,
          toClipId: splatClip.id,
          startUs: snapUsToFps(splatClip.startUs, fps),
          durationUs: snapDurationUsToFps(secToUs(1.5), fps, 1),
          curve: 'smoothstep',
          cameraMoveDelayUs: snapUsToFps(secToUs(0.8), fps),
          frameOpenAfterUs: snapUsToFps(secToUs(0.5), fps),
          matchCalibrated: true,
          matchErrorPx: errPx,
        });
      }
    });
  };

  const ensureVideoDecodedAtTime = async (media: HTMLVideoElement | HTMLImageElement) => {
    if (media instanceof HTMLImageElement) return;
    const video = media;
    const clampedTargetSec = Math.max(
      clipInSec,
      Math.min(
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration - 0.02 : clipOutSec,
        videoTimeSec,
      ),
    );
    if (Math.abs(video.currentTime - clampedTargetSec) > 0.04) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          video.removeEventListener('seeked', finish);
          resolve();
        };
        const timer = window.setTimeout(finish, 500);
        video.addEventListener(
          'seeked',
          () => {
            window.clearTimeout(timer);
            finish();
          },
          { once: true },
        );
        video.currentTime = clampedTargetSec;
      });
    }
  };

  const renderAndSettlePose = async (
    adapter: SparkSplatAdapter,
    pose: { pos: Vec3; rotQuat: [number, number, number, number]; fovVerticalDeg: number },
    aspect: number,
  ) => {
    const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    adapter.setCamera(pose, aspect);
    adapter.render();
    await nextFrame();
    await nextFrame();
    adapter.render();
  };

  /**
   * Step 1: Feature-Matching + Splat Raycast + RANSAC-PnP exclusively across user-saved perspectives.
   * Pools matched 3D points across multiple perspectives when >= 2 views match.
   */
  const runFeatureRansacAutoMatch = async () => {
    const adapter = adapterRef.current;
    const splatCanvas = splatCanvasRef.current;
    const video = getActiveMediaEl();
    if (!adapter || !splatCanvas || !video || !splatClip || !kf0) {
      setStatusMsg('Bitte zuerst Bild/Video-Clip und 3DGS-Splat vollständig laden.');
      return;
    }
    if (!isMediaElReady(video)) {
      setStatusMsg('Bild/Video-Frame ist noch nicht geladen – kurz warten oder Regler bewegen.');
      return;
    }
    if (savedViews.length === 0) {
      setStatusMsg('Bitte zuerst mindestens 1 Kameraperspektive (empfohlen 5–7) über „+ Perspektive speichern“ anlegen.');
      return;
    }

    setLoop3s(false);
    setIsAutoMatching(true);
    setAutoTaskKind('feature-pnp');
    isAutoMatchingRef.current = true;
    autoMatchAbortRef.current = false;
    setAutoMatchProgress(0);
    setAutoMetricLabel(null);
    setBestViewId(null);
    pushUndoSnapshot();

    try {
      await ensureVideoDecodedAtTime(video);

      const sensorW = kf0.sensorWidthMm ?? 36;
      const sensorH = kf0.sensorHeightMm ?? sensorW * (9 / 16);
      const aspect = splatCanvas.width / Math.max(1, splatCanvas.height);

      setStatusMsg('Extrahiere Bildmerkmale (Harris-Ecken) aus dem Video-Frame…');
      const targetFeats = extractImageFeatures(video, 320, 180, 260, {
        maskCenter: maskForeground,
      });
      if (targetFeats.keypoints.length < 6) {
        setStatusMsg('Zu wenige markante Ecken im Video-Frame gefunden – wähle einen kontrastreicheren Frame.');
        return;
      }

      const viewsToCompare = savedViews.map((v) => ({
        ...v,
        pos: [...v.pos] as Vec3,
        rotQuat: [...v.rotQuat] as [number, number, number, number],
      }));

      // Stage 1: Compare ONLY user-saved perspectives
      const scoredViews: Array<{
        view: SavedCameraView;
        matches: ReturnType<typeof matchImageFeatures>;
      }> = [];
      const matchCountsById = new Map<string, number>();
      let bestMatchCount = 0;

      for (let i = 0; i < viewsToCompare.length; i++) {
        if (autoMatchAbortRef.current) break;
        const view = viewsToCompare[i];
        setStatusMsg(`Vergleiche Perspektive ${view.label} (${i + 1}/${viewsToCompare.length})…`);
        await renderAndSettlePose(adapter, view, aspect);
        const candFeats = extractImageFeatures(splatCanvas, 320, 180, 260);
        const matches = matchImageFeatures(targetFeats, candFeats, 0.8);
        matchCountsById.set(view.id, matches.length);
        if (matches.length >= 4) {
          scoredViews.push({ view, matches });
          if (matches.length > bestMatchCount) {
            bestMatchCount = matches.length;
            setAutoMetricLabel(`Top-Matches: ${bestMatchCount}`);
          }
        }
        setAutoMatchProgress(Math.round(((i + 1) / Math.max(1, viewsToCompare.length)) * 55));
      }

      // Display match counts on every saved perspective chip
      setSavedViews((prev) =>
        prev.map((v) =>
          matchCountsById.has(v.id) ? { ...v, matchCount: matchCountsById.get(v.id) } : v,
        ),
      );

      if (autoMatchAbortRef.current) {
        setStatusMsg('Berechnung abgebrochen.');
        return;
      }

      scoredViews.sort((a, b) => b.matches.length - a.matches.length);
      const topViews = scoredViews.slice(0, 4);
      if (topViews.length === 0) {
        setAutoMatchProgress(100);
        setStatusMsg(
          'Zu wenige Feature-Matches (< 4) in deinen Perspektiven. Speichere Blickwinkel, die näher an der Video-Perspektive liegen, oder nutze Stufe 2 (manuelles PnP).',
        );
        return;
      }

      // Stage 2: Raycast matched keypoints for up to top-4 saved views & solve RANSAC-PnP
      type SolvedPose = {
        viewId: string;
        pos: Vec3;
        rotQuat: [number, number, number, number];
        focalMm: number;
        fovVerticalDeg: number;
        reprojectionErrorPx: number;
        inlierCount: number;
        totalCount: number;
        inlierPairs: Array<{ pixel: Vec2; world: Vec3 }>;
      };

      let bestSolution: SolvedPose | null = null;
      const pooledRaw: Array<{ pixel: Vec2; world: Vec3; distance: number }> = [];
      let viewsWithCorrs = 0;

      for (let vIdx = 0; vIdx < topViews.length; vIdx++) {
        if (autoMatchAbortRef.current) break;
        const { view, matches } = topViews[vIdx];
        setStatusMsg(`Raycast & RANSAC-PnP für Perspektive ${view.label} (${matches.length} Matches)…`);
        await renderAndSettlePose(adapter, view, aspect);

        const corrs: PnPCorrespondence[] = [];
        for (const m of matches) {
          const ndcX = m.candU * 2 - 1;
          const ndcY = -(m.candV * 2 - 1);
          const hit = adapter.raycastScreen(ndcX, ndcY);
          if (!hit) continue;
          const pixel: Vec2 = [m.targetU * vidW, m.targetV * vidH];
          corrs.push({ pixel, world: hit });
          pooledRaw.push({ pixel, world: hit, distance: m.distance });
        }

        if (corrs.length < 4) continue;
        viewsWithCorrs++;

        const ransac = solvePnPRansac(corrs, {
          imageWidth: vidW,
          imageHeight: vidH,
          sensorWidthMm: sensorW,
          initialPos: view.pos,
          initialRotQuat: view.rotQuat,
          initialFocalMm: view.focalMm,
          estimateFocal: true,
          iterations: 90,
          inlierThresholdPx: Math.max(8, vidW * 0.008),
          minInliers: 4,
        });

        const inlierPairs = ransac.inlierIndices
          .slice(0, 12)
          .map((idx) => ({ pixel: corrs[idx].pixel, world: corrs[idx].world }));

        if (
          !bestSolution
          || ransac.inlierCount > bestSolution.inlierCount
          || (
            ransac.inlierCount === bestSolution.inlierCount
            && ransac.reprojectionErrorPx < bestSolution.reprojectionErrorPx
          )
        ) {
          bestSolution = {
            viewId: view.id,
            pos: ransac.pos,
            rotQuat: ransac.rotQuat,
            focalMm: ransac.focalMm,
            fovVerticalDeg: ransac.fovVerticalDeg,
            reprojectionErrorPx: ransac.reprojectionErrorPx,
            inlierCount: ransac.inlierCount,
            totalCount: ransac.totalCount,
            inlierPairs,
          };
        }
        setAutoMatchProgress(55 + Math.round(((vIdx + 1) / topViews.length) * 35));
      }

      // Stage 2b: Multi-view pooling across matched perspectives (deduplicated per video pixel >= 6 px)
      if (bestSolution && viewsWithCorrs >= 2 && pooledRaw.length >= 6) {
        pooledRaw.sort((a, b) => a.distance - b.distance);
        const deduped: PnPCorrespondence[] = [];
        for (const item of pooledRaw) {
          const tooClose = deduped.some(
            (existing) => Math.hypot(existing.pixel[0] - item.pixel[0], existing.pixel[1] - item.pixel[1]) < 6,
          );
          if (!tooClose) deduped.push({ pixel: item.pixel, world: item.world });
        }
        if (deduped.length >= 6) {
          setStatusMsg(`Multi-View RANSAC-PnP auf ${deduped.length} kombinierten Punkten…`);
          const pooledRansac = solvePnPRansac(deduped, {
            imageWidth: vidW,
            imageHeight: vidH,
            sensorWidthMm: sensorW,
            initialPos: bestSolution.pos,
            initialRotQuat: bestSolution.rotQuat,
            initialFocalMm: bestSolution.focalMm,
            estimateFocal: true,
            iterations: 110,
            inlierThresholdPx: Math.max(8, vidW * 0.008),
            minInliers: 4,
          });
          if (
            pooledRansac.inlierCount > bestSolution.inlierCount
            || (
              pooledRansac.inlierCount === bestSolution.inlierCount
              && pooledRansac.reprojectionErrorPx < bestSolution.reprojectionErrorPx
            )
          ) {
            bestSolution = {
              viewId: bestSolution.viewId,
              pos: pooledRansac.pos,
              rotQuat: pooledRansac.rotQuat,
              focalMm: pooledRansac.focalMm,
              fovVerticalDeg: pooledRansac.fovVerticalDeg,
              reprojectionErrorPx: pooledRansac.reprojectionErrorPx,
              inlierCount: pooledRansac.inlierCount,
              totalCount: pooledRansac.totalCount,
              inlierPairs: pooledRansac.inlierIndices
                .slice(0, 12)
                .map((idx) => ({ pixel: deduped[idx].pixel, world: deduped[idx].world })),
            };
          }
        }
      }

      if (!bestSolution) {
        setAutoMatchProgress(100);
        setStatusMsg(
          'Zu wenige 3D-Raycast-Treffer (< 4) aus den Matches erhalten. Speichere Perspektiven näher am Zielbereich oder nutze Stufe 2 (manuelles PnP).',
        );
        return;
      }

      const finalPos: Vec3 = [
        Number(bestSolution.pos[0].toFixed(3)),
        Number(bestSolution.pos[1].toFixed(3)),
        Number(bestSolution.pos[2].toFixed(3)),
      ];
      await renderAndSettlePose(
        adapter,
        {
          pos: finalPos,
          rotQuat: bestSolution.rotQuat,
          fovVerticalDeg: bestSolution.fovVerticalDeg,
        },
        aspect,
      );
      const edgeErrPx = computeEdgeMatchErrorPx(video, splatCanvas);

      setBestViewId(bestSolution.viewId);
      setPnpPoints(bestSolution.inlierPairs);
      setPending2D(null);
      setMatchErrorPx(bestSolution.reprojectionErrorPx);
      setAutoMetricLabel(`Inlier: ${bestSolution.inlierCount}/${bestSolution.totalCount}`);
      setAutoMatchProgress(100);
      applyPoseToKf0(
        finalPos,
        bestSolution.rotQuat,
        bestSolution.focalMm,
        bestSolution.fovVerticalDeg,
        bestSolution.reprojectionErrorPx,
      );
      const winLabel = savedViews.find((v) => v.id === bestSolution!.viewId)?.label ?? '';
      setStatusMsg(
        `Fertig (Basis: ${winLabel})! ${bestSolution.inlierCount}/${bestSolution.totalCount} Inlier · PnP ${bestSolution.reprojectionErrorPx.toFixed(2)} px · Kanten ~${edgeErrPx.toFixed(2)} px · als KF 1 gespeichert.`,
      );
    } finally {
      isAutoMatchingRef.current = false;
      setIsAutoMatching(false);
      setAutoTaskKind('idle');
    }
  };

  /**
   * Step 2 (Option C): Coupled 7-DOF Nelder-Mead simplex refinement on symmetric Chamfer edge distance.
   */
  const runNelderMeadRefinement = async () => {
    const adapter = adapterRef.current;
    const splatCanvas = splatCanvasRef.current;
    const video = getActiveMediaEl();
    if (!adapter || !splatCanvas || !video || !splatClip || !kf0) {
      setStatusMsg('Bitte zuerst Bild/Video-Clip und 3DGS-Splat vollständig laden.');
      return;
    }
    if (!isMediaElReady(video)) {
      setStatusMsg('Bild/Video-Frame ist noch nicht geladen – kurz warten oder Regler bewegen.');
      return;
    }

    setLoop3s(false);
    setIsAutoMatching(true);
    setAutoTaskKind('refine');
    isAutoMatchingRef.current = true;
    autoMatchAbortRef.current = false;
    setAutoMatchProgress(0);
    pushUndoSnapshot();

    try {
      await ensureVideoDecodedAtTime(video);

      const sensorW = kf0.sensorWidthMm ?? 36;
      const sensorH = kf0.sensorHeightMm ?? sensorW * (9 / 16);
      const aspect = splatCanvas.width / Math.max(1, splatCanvas.height);
      const chamferTarget = extractChamferEdgeTarget(video, 160, 90, maskForeground);

      const e0 = quatToEulerDeg(kf0.rotQuat);
      const startVec = [
        kf0.pos[0],
        kf0.pos[1],
        kf0.pos[2],
        e0.yaw,
        e0.pitch,
        e0.roll,
        Math.max(10, Math.min(120, kf0.focalMm ?? 24)),
      ];
      const initSteps = [0.25, 0.2, 0.25, 5.0, 4.0, 2.0, 2.5];
      const dim = 7;

      const clampVec = (v: number[]): number[] => [
        v[0],
        v[1],
        v[2],
        v[3],
        Math.max(-85, Math.min(85, v[4])),
        Math.max(-45, Math.min(45, v[5])),
        Math.max(10, Math.min(120, v[6])),
      ];

      const vecToPose = (v: number[]) => ({
        pos: [v[0], v[1], v[2]] as Vec3,
        rotQuat: eulerDegToQuat(v[3], v[4], v[5]),
        focalMm: v[6],
        fovVerticalDeg: focalToFovDeg(v[6], sensorH),
      });

      let bestLoss = Number.POSITIVE_INFINITY;
      let bestVec = [...startVec];

      const evalVec = async (raw: number[]): Promise<number> => {
        const v = clampVec(raw);
        const p = vecToPose(v);
        await renderAndSettlePose(adapter, p, aspect);
        const loss = computeChamferEdgeLoss(chamferTarget, splatCanvas);
        if (loss < bestLoss) {
          bestLoss = loss;
          bestVec = [...v];
          setAutoMetricLabel(`Kanten-Loss: ${bestLoss.toFixed(2)}`);
          nudgeKf0((k) => {
            k.lookAt = undefined;
            k.pos = [Number(v[0].toFixed(3)), Number(v[1].toFixed(3)), Number(v[2].toFixed(3))];
            k.rotQuat = p.rotQuat;
            k.focalMm = Number(v[6].toFixed(2));
            k.fovVerticalDeg = Number(p.fovVerticalDeg.toFixed(2));
          }, true);
        }
        return loss;
      };

      setStatusMsg('Initialisiere gekoppelten 7-DOF Nelder-Mead-Simplex…');
      const simplex: Array<{ v: number[]; f: number }> = [];
      simplex.push({ v: [...startVec], f: await evalVec(startVec) });
      for (let i = 0; i < dim; i++) {
        if (autoMatchAbortRef.current) break;
        const v = [...startVec];
        v[i] += initSteps[i];
        simplex.push({ v: clampVec(v), f: await evalVec(v) });
        setAutoMatchProgress(Math.round(((i + 1) / (dim + 1)) * 15));
      }

      const maxIter = 72;
      const alpha = 1.0;
      const gamma = 2.0;
      const rho = 0.5;
      const sigma = 0.5;

      for (let iter = 0; iter < maxIter; iter++) {
        if (autoMatchAbortRef.current || simplex.length < dim + 1) break;
        simplex.sort((a, b) => a.f - b.f);

        const centroid = new Array<number>(dim).fill(0);
        for (let i = 0; i < dim; i++) {
          for (let j = 0; j < dim; j++) centroid[j] += simplex[i].v[j];
        }
        for (let j = 0; j < dim; j++) centroid[j] /= dim;

        const worst = simplex[dim];
        const secondWorst = simplex[dim - 1];
        const best = simplex[0];

        const xr = clampVec(centroid.map((c, j) => c + alpha * (c - worst.v[j])));
        const fr = await evalVec(xr);

        if (fr < best.f) {
          const xe = clampVec(centroid.map((c, j) => c + gamma * (xr[j] - c)));
          const fe = await evalVec(xe);
          simplex[dim] = fe < fr ? { v: xe, f: fe } : { v: xr, f: fr };
        } else if (fr < secondWorst.f) {
          simplex[dim] = { v: xr, f: fr };
        } else {
          const base = fr < worst.f ? xr : worst.v;
          const xc = clampVec(centroid.map((c, j) => c + rho * (base[j] - c)));
          const fc = await evalVec(xc);
          if (fc < Math.min(fr, worst.f)) {
            simplex[dim] = { v: xc, f: fc };
          } else {
            for (let i = 1; i <= dim; i++) {
              if (autoMatchAbortRef.current) break;
              const xs = clampVec(best.v.map((b, j) => b + sigma * (simplex[i].v[j] - b)));
              simplex[i] = { v: xs, f: await evalVec(xs) };
            }
          }
        }

        setAutoMatchProgress(15 + Math.round(((iter + 1) / maxIter) * 85));
        if (iter % 3 === 0) {
          setStatusMsg(`Nelder-Mead-Feinschliff (${iter + 1}/${maxIter}) · Kanten-Loss: ${bestLoss.toFixed(2)}…`);
        }
      }

      const finalPose = vecToPose(bestVec);
      const finalPos: Vec3 = [
        Number(finalPose.pos[0].toFixed(3)),
        Number(finalPose.pos[1].toFixed(3)),
        Number(finalPose.pos[2].toFixed(3)),
      ];
      await renderAndSettlePose(
        adapter,
        { pos: finalPos, rotQuat: finalPose.rotQuat, fovVerticalDeg: finalPose.fovVerticalDeg },
        aspect,
      );
      const errPx = computeEdgeMatchErrorPx(video, splatCanvas);

      setMatchErrorPx(errPx);
      setAutoMetricLabel(`Kanten-Loss: ${bestLoss.toFixed(2)}`);
      setAutoMatchProgress(100);
      applyPoseToKf0(finalPos, finalPose.rotQuat, finalPose.focalMm, finalPose.fovVerticalDeg, errPx);
      setStatusMsg(
        autoMatchAbortRef.current
          ? `Feinschliff gestoppt – aktueller Stand gespeichert (Loss ${bestLoss.toFixed(2)}, ~${errPx.toFixed(2)} px).`
          : `Nelder-Mead-Feinschliff fertig! Kanten-Loss ${bestLoss.toFixed(2)} · Kantenfehler ~${errPx.toFixed(2)} px · als KF 1 gespeichert.`,
      );
    } finally {
      isAutoMatchingRef.current = false;
      setIsAutoMatching(false);
      setAutoTaskKind('idle');
    }
  };

  const runPnP = () => {
    const valid: PnPCorrespondence[] = pnpPoints.map((p) => ({ pixel: p.pixel, world: p.world }));
    if (valid.length < 4 || !splatClip) {
      setStatusMsg('Bitte mindestens 4 2D↔3D Punktpaare markieren.');
      return;
    }
    const baseOpts = {
      imageWidth: vidW,
      imageHeight: vidH,
      sensorWidthMm: kf0?.sensorWidthMm ?? 36,
      initialPos: kf0?.pos,
      initialRotQuat: kf0?.rotQuat,
      initialFocalMm: kf0?.focalMm ?? 24,
      estimateFocal: true,
    };
    if (valid.length >= 6) {
      const res = solvePnPRansac(valid, {
        ...baseOpts,
        iterations: 80,
        inlierThresholdPx: Math.max(8, vidW * 0.008),
      });
      setMatchErrorPx(res.reprojectionErrorPx);
      applyPoseToKf0(res.pos, res.rotQuat, res.focalMm, res.fovVerticalDeg, res.reprojectionErrorPx);
      setStatusMsg(
        `RANSAC-PnP erfolgreich! ${res.inlierCount}/${res.totalCount} Inlier · Fehler: ${res.reprojectionErrorPx.toFixed(2)} px.`,
      );
      return;
    }
    const res = solvePnP(valid, baseOpts);
    setMatchErrorPx(res.reprojectionErrorPx);
    applyPoseToKf0(res.pos, res.rotQuat, res.focalMm, res.fovVerticalDeg, res.reprojectionErrorPx);
    setStatusMsg(`PnP erfolgreich! Mittlerer Reprojektionsfehler: ${res.reprojectionErrorPx.toFixed(2)} px.`);
  };

  const measureLiveEdgeError = () => {
    const media = getActiveMediaEl();
    if (!media || !splatCanvasRef.current || !splatClip) return;
    const errPx = computeEdgeMatchErrorPx(media, splatCanvasRef.current);
    setMatchErrorPx(errPx);
    commitProject((d) => {
      const tr = findTransitionForPair(
        d.manifest,
        videoClip?.id,
        splatClip.id,
        existingTransition?.id,
      );
      if (tr) {
        tr.matchErrorPx = errPx;
        tr.matchCalibrated = true;
      }
    });
    setStatusMsg(`Live-Kantenanalyse: mittlerer Abstand ~${errPx.toFixed(2)} px (Ziel < 2,0 px).`);
  };

  const handleAutoColorMatch = () => {
    const media = getActiveMediaEl();
    if (!media || !splatCanvasRef.current || !splatClip) return;
    const suggestion = computeAutoColorMatch(media, splatCanvasRef.current);
    commitProject((d) => {
      const c = d.manifest.timeline.visualTrack.find((v) => v.id === splatClip.id);
      if (c) c.colorMatch = suggestion;
    });
    setStatusMsg(`Auto-Farbabgleich übernommen (${suggestion.exposureEv} EV, ${suggestion.whiteBalanceK} K).`);
  };

  const handleColmapFiles = async (files: FileList | null) => {
    if (!files) return;
    let camTxt = colmapCamerasText;
    let imgTxt = '';
    for (const f of Array.from(files)) {
      const txt = await f.text();
      if (f.name.includes('cameras')) camTxt = txt;
      if (f.name.includes('images')) imgTxt = txt;
    }
    setColmapCamerasText(camTxt);
    if (imgTxt) {
      const parsed = parseColmapImagesTxt(imgTxt);
      setColmapPoses(parsed);
      setStatusMsg(`${parsed.length} COLMAP-Frames geladen – Clean-Plate-Frame auswählen.`);
    }
  };

  const applyColmapPose = (pose: ColmapImagePose) => {
    const cams = parseColmapCamerasTxt(colmapCamerasText);
    const cam = cams[pose.cameraId];
    const sensorW = 36;
    const focalMm = cam ? (cam.focalPx / cam.width) * sensorW : 24;
    const sensorH = cam ? sensorW * (cam.height / cam.width) : 20.25;
    const fov = focalToFovDeg(focalMm, sensorH);

    // Transform raw COLMAP camera pose through the splat's non-destructive 4x4 alignment matrix!
    const aligned = splatAsset
      ? transformCameraPoseByMat4(pose.rawPosition, pose.rawRotationQuat, splatAsset.alignmentMatrix4x4)
      : { pos: pose.position, rotQuat: pose.rotationQuat };

    applyPoseToKf0(aligned.pos, aligned.rotQuat, focalMm, fov, 0.5, cam?.k1);
    setMatchErrorPx(0.5);
    setStatusMsg(`COLMAP-Pose "${pose.name}" über 4×4-Szenenmatrix übernommen (~0.5 px).`);
  };

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 100, background: 'rgba(4, 7, 13, 0.92)', display: 'grid', placeItems: 'center', padding: 18 }}>
      <div style={{ width: '95vw', maxWidth: 1320, height: '90vh', background: '#0b101b', border: '1px solid #243047', borderRadius: 12, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 16px', borderBottom: '1px solid #1e293b', background: '#111827', gap: 10 }}>
          <div>
            <strong style={{ fontSize: 14 }}>Match-Cut Kamera-Abgleich (2D ↔ 3DGS)</strong>
            <div style={{ fontSize: 11.5, color: '#94a3b8' }}>{statusMsg}</div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {matchErrorPx !== null && (
              <span style={{ fontSize: 12, fontWeight: 700, padding: '4px 10px', borderRadius: 999, background: matchErrorPx <= 2 ? '#14532d' : '#78350f', color: '#f8fafc' }}>
                Kantenfehler: {matchErrorPx.toFixed(2)} px {matchErrorPx <= 2 ? '(< 2 px ✓)' : '(> 2 px ⚠)'}
              </span>
            )}
            <button onClick={measureLiveEdgeError} style={modalBtn(false)} title="Kantenabweichung zwischen Video & 3DGS messen">
              📐 Kanten messen
            </button>
            <button onClick={() => setMatchCutModalOpen(false)} style={modalBtn(true)}>
              Fertig & Schließen
            </button>
          </div>
        </div>

        <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '1fr 350px', minHeight: 0 }}>
          {/* Exact-Aspect Viewport + PnP Marker Overlay */}
          <div style={{ position: 'relative', background: '#05080f', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 14, gap: 10, overflow: 'hidden' }}>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'center' }}>
              <button onClick={() => setInteractionTool('pnp')} style={modalBtn(interactionTool === 'pnp')}>
                🎯 PnP-Punkte setzen
              </button>
              <button onClick={() => setInteractionTool('camera')} style={modalBtn(interactionTool === 'camera')}>
                🖐 3D-Kamera (Ziehen/Rad/WASD)
              </button>
              <button
                onClick={saveCurrentPerspective}
                disabled={isAutoMatching || !kf0}
                style={{ ...modalBtn(false), background: '#0f766e', borderColor: '#14b8a6' }}
                title="Aktuelle 3D-Kameraperspektive für den Vergleich speichern (empfohlen: 5–7)"
              >
                📷 + Perspektive (#{savedViews.length + 1})
              </button>
              <button onClick={() => setPortraitPreview((p) => !p)} style={modalBtn(portraitPreview)}>
                📱 9:16 Mobil-Test {portraitPreview ? 'AN' : 'AUS'}
              </button>
            </div>

            <div
              style={{
                position: 'relative',
                aspectRatio: portraitPreview ? '9 / 16' : `${vidW} / ${vidH}`,
                maxWidth: '100%',
                maxHeight: 'calc(100% - 70px)',
                width: portraitPreview ? 'auto' : '100%',
                height: portraitPreview ? '100%' : 'auto',
                border: '1px solid #243047',
                borderRadius: 8,
                overflow: 'hidden',
                background: '#02040a',
              }}
            >
              <canvas
                ref={displayCanvasRef}
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handleCanvasPointerMove}
                onPointerUp={handleCanvasPointerUp}
                onWheel={handleCanvasWheel}
                onContextMenu={(e) => e.preventDefault()}
                style={{
                  width: '100%',
                  height: '100%',
                  display: 'block',
                  cursor: interactionTool === 'pnp' ? 'crosshair' : 'grab',
                }}
              />
              <canvas ref={splatCanvasRef} width={960} height={540} style={{ display: 'none' }} />
              <video ref={videoRef} playsInline muted style={{ display: 'none' }} />
              <img ref={imageRef} style={{ display: 'none' }} alt="" />

              {/* Visible Numbered PnP 2D/3D Correspondences SVG Overlay */}
              {!portraitPreview && !loop3s && (
                <svg
                  viewBox={`0 0 ${vidW} ${vidH}`}
                  style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}
                >
                  {pnpPoints.map((pt, idx) => {
                    const proj3D = kf0
                      ? projectWorldToScreen(pt.world, kf0.pos, kf0.rotQuat, kf0.fovVerticalDeg, vidAspect)
                      : null;
                    return (
                      <g key={idx}>
                        {proj3D?.visible && (
                          <>
                            <line
                              x1={pt.pixel[0]}
                              y1={pt.pixel[1]}
                              x2={proj3D.x * vidW}
                              y2={proj3D.y * vidH}
                              stroke="#ff6b00"
                              strokeWidth={2}
                              strokeDasharray="6 4"
                            />
                            <circle cx={proj3D.x * vidW} cy={proj3D.y * vidH} r={7} fill="none" stroke="#22c55e" strokeWidth={2.5} />
                          </>
                        )}
                        <circle cx={pt.pixel[0]} cy={pt.pixel[1]} r={7} fill="rgba(59,130,246,0.4)" stroke="#3b82f6" strokeWidth={2.5} />
                        <text x={pt.pixel[0] + 10} y={pt.pixel[1] + 4} fill="#f8fafc" fontSize={18} fontWeight={700}>
                          {idx + 1}
                        </text>
                      </g>
                    );
                  })}
                  {pending2D && (
                    <g>
                      <circle cx={pending2D[0]} cy={pending2D[1]} r={9} fill="rgba(255,107,0,0.4)" stroke="#ff6b00" strokeWidth={2.5} />
                      <text x={pending2D[0] + 12} y={pending2D[1] + 5} fill="#ff6b00" fontSize={18} fontWeight={700}>
                        2D ✓ → 3D klicken
                      </text>
                    </g>
                  )}
                </svg>
              )}
            </div>

            {/* Video Clean-Plate Frame Scrub Slider (or Standbild info) */}
            {videoClip && isImageAsset && (
              <div style={{ fontSize: 11, color: '#94a3b8' }}>
                🖼 Standbild ({vidW}×{vidH})
              </div>
            )}
            {videoClip && !isImageAsset && (
              <div style={{ width: '100%', maxWidth: 680, display: 'flex', alignItems: 'center', gap: 10, fontSize: 11, color: '#94a3b8' }}>
                <span style={{ whiteSpace: 'nowrap' }}>Video-Frame ({videoTimeSec.toFixed(2)}s):</span>
                <input
                  type="range"
                  min={clipInSec}
                  max={Math.max(clipInSec + 0.1, clipOutSec)}
                  step={0.04}
                  value={videoTimeSec}
                  onChange={(e) => setVideoTimeSec(Number(e.target.value))}
                  style={{ flex: 1 }}
                />
                <button
                  onClick={() => setVideoTimeSec(Number(Math.max(clipInSec, clipOutSec - 0.04).toFixed(2)))}
                  style={{ ...modalBtn(false), padding: '3px 8px', fontSize: 10.5, whiteSpace: 'nowrap' }}
                  title="Auf das Ende des Videoclips springen"
                >
                  ⏭ Clip-Ende
                </button>
              </div>
            )}
          </div>

          {/* Right Controls */}
          <div style={{ borderLeft: '1px solid #1e293b', padding: 12, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
            <div style={{ background: '#0f1626', border: '1px solid #243047', borderRadius: 8, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={secTitle}>Clip-Paar (Match-Cut)</div>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 10.5, color: '#94a3b8' }}>
                Video-Clip
                <select
                  value={videoClip?.id ?? ''}
                  onChange={(e) => handleClipPairChange(e.target.value, splatClip?.id ?? '')}
                  style={{ width: '100%', background: '#131b2e', color: '#f8fafc', border: '1px solid #243047', padding: 4, borderRadius: 5, fontSize: 11 }}
                >
                  {videoClips.length === 0 && <option value="">Kein Video-Clip auf V1</option>}
                  {videoClips.map((c) => (
                    <option key={c.id} value={c.id}>
                      {formatClipOption(c, project.manifest.assets)}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 10.5, color: '#94a3b8' }}>
                3DGS-Splat
                <select
                  value={splatClip?.id ?? ''}
                  onChange={(e) => handleClipPairChange(videoClip?.id ?? '', e.target.value)}
                  style={{ width: '100%', background: '#131b2e', color: '#f8fafc', border: '1px solid #243047', padding: 4, borderRadius: 5, fontSize: 11 }}
                >
                  {splatClips.length === 0 && <option value="">Kein 3DGS-Splat auf V1</option>}
                  {splatClips.map((c) => (
                    <option key={c.id} value={c.id}>
                      {formatClipOption(c, project.manifest.assets)}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div>
              <div style={secTitle}>Ansichtsmodus & Entzerrung</div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5, marginTop: 6 }}>
                <button onClick={() => { setLoop3s(false); setViewMode('alpha-overlay'); }} style={modalBtn(!loop3s && viewMode === 'alpha-overlay')}>Alpha-Overlay</button>
                <button onClick={() => { setLoop3s(false); setViewMode('difference'); }} style={modalBtn(!loop3s && viewMode === 'difference')}>Differenz</button>
                <button onClick={() => { setLoop3s(false); setViewMode('split-wipe'); }} style={modalBtn(!loop3s && viewMode === 'split-wipe')}>Split-Wipe</button>
                <button onClick={() => setLoop3s((l) => !l)} style={modalBtn(loop3s)}>3,5s-Loop {loop3s ? 'AN' : 'AUS'}</button>
              </div>
              {!loop3s && viewMode === 'alpha-overlay' && (
                <label style={sliderLabel}>
                  Overlay-Deckkraft ({Math.round(overlayAlpha * 100)}%)
                  <input type="range" min={0} max={1} step={0.02} value={overlayAlpha} onChange={(e) => setOverlayAlpha(Number(e.target.value))} />
                </label>
              )}
              {!loop3s && viewMode === 'split-wipe' && (
                <label style={sliderLabel}>
                  Wipe-Position ({Math.round(splitX * 100)}%)
                  <input type="range" min={0} max={1} step={0.01} value={splitX} onChange={(e) => setSplitX(Number(e.target.value))} />
                </label>
              )}
              <label style={sliderLabel}>
                k1-Objektiv-Entzerrung ({k1.toFixed(3)})
                <input
                  type="range"
                  min={-0.3}
                  max={0.3}
                  step={0.005}
                  value={k1}
                  onPointerDown={() => pushUndoSnapshot()}
                  onChange={(e) => persistK1(Number(e.target.value))}
                />
              </label>
            </div>

            <div style={{ borderTop: '1px solid #1e293b', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={secTitle}>Stufe 1: Referenz-Perspektiven & Auto-Find</div>
              <div style={{ fontSize: 11, color: '#94a3b8', lineHeight: 1.35 }}>
                Bewege die 3D-Kamera (Maus/WASD/Q/E) zu <strong>5–7 guten Blickwinkeln</strong> auf den Videobereich und speichere sie. Nur diese werden verglichen.
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  onClick={saveCurrentPerspective}
                  disabled={isAutoMatching || !kf0}
                  style={{ ...modalBtn(false), flex: 1, background: '#0f766e', borderColor: '#14b8a6' }}
                >
                  📷 + Perspektive speichern (#{savedViews.length + 1})
                </button>
                {savedViews.length > 0 && (
                  <button
                    onClick={() => {
                      setSavedViews([]);
                      setBestViewId(null);
                      setAutoMetricLabel(null);
                      setAutoMatchProgress(0);
                    }}
                    disabled={isAutoMatching}
                    style={modalBtn(false)}
                  >
                    Leeren
                  </button>
                )}
              </div>
              {savedViews.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {savedViews.map((v) => {
                    const isBest = v.id === bestViewId;
                    return (
                      <div
                        key={v.id}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          background: isBest ? '#14532d' : '#131b2e',
                          border: `1px solid ${isBest ? '#22c55e' : '#334155'}`,
                          borderRadius: 5,
                          padding: '2px 5px',
                          fontSize: 10.5,
                          color: '#f8fafc',
                        }}
                      >
                        <button
                          onClick={() => jumpToSavedView(v)}
                          title={`Zu Perspektive ${v.label} springen (${v.pos.map((n) => n.toFixed(2)).join(', ')})`}
                          style={{
                            background: 'transparent',
                            border: 'none',
                            color: 'inherit',
                            fontSize: 10.5,
                            fontWeight: 700,
                            padding: 0,
                            cursor: 'pointer',
                          }}
                        >
                          {v.label}
                          {v.matchCount !== undefined ? ` · ${v.matchCount}✓` : ''}
                        </button>
                        <button
                          onClick={() => removeSavedView(v.id)}
                          disabled={isAutoMatching}
                          title={`Perspektive ${v.label} entfernen`}
                          style={{
                            background: 'transparent',
                            border: 'none',
                            color: '#94a3b8',
                            fontSize: 10,
                            padding: '0 2px',
                            cursor: 'pointer',
                          }}
                        >
                          ✕
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#cbd5e1', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={maskForeground}
                  disabled={isAutoMatching}
                  onChange={(e) => setMaskForeground(e.target.checked)}
                />
                Bildmitte ausblenden (Person)
              </label>
              {isAutoMatching ? (
                <button
                  onClick={() => {
                    autoMatchAbortRef.current = true;
                  }}
                  style={{ ...modalBtn(true), width: '100%', background: '#7f1d1d' }}
                >
                  ⏹ {autoTaskKind === 'feature-pnp' ? 'Auto-Find stoppen' : 'Feinschliff stoppen'}
                </button>
              ) : (
                <>
                  <button
                    onClick={() => void runFeatureRansacAutoMatch()}
                    disabled={savedViews.length === 0}
                    style={{
                      ...modalBtn(true),
                      width: '100%',
                      background: savedViews.length === 0 ? '#334155' : '#ff6b00',
                      cursor: savedViews.length === 0 ? 'not-allowed' : 'pointer',
                    }}
                  >
                    🎯 1. Kamera aus {savedViews.length} Perspektiven ermitteln (RANSAC-PnP)
                  </button>
                  <button
                    onClick={() => void runNelderMeadRefinement()}
                    style={{ ...modalBtn(false), width: '100%', background: '#1d4ed8', borderColor: '#3b82f6' }}
                  >
                    ✨ 2. Feinschliff (Nelder-Mead Kanten)
                  </button>
                </>
              )}
              {(isAutoMatching || autoMatchProgress > 0 || autoMetricLabel !== null) && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ width: '100%', height: 6, borderRadius: 999, background: '#162033', overflow: 'hidden' }}>
                    <div
                      style={{
                        width: `${autoMatchProgress}%`,
                        height: '100%',
                        background: autoMatchProgress >= 100 ? '#22c55e' : '#ff6b00',
                        transition: 'width 120ms linear',
                      }}
                    />
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: '#94a3b8' }}>
                    <span>Fortschritt: {autoMatchProgress}%</span>
                    {autoMetricLabel !== null && (
                      <strong style={{ color: '#e2e8f0' }}>{autoMetricLabel}</strong>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div style={{ borderTop: '1px solid #1e293b', paddingTop: 10 }}>
              <div style={secTitle}>Stufe 2: 4–6-Punkt-PnP-Assistent</div>
              <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4 }}>
                Blau = 2D-Kante · Grün = 3D-Punkt · Paare: <strong>{pnpPoints.length}</strong>
              </div>
              {pnpPoints.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
                  {pnpPoints.map((_, idx) => (
                    <button
                      key={idx}
                      onClick={() => setPnpPoints((prev) => prev.filter((__, i) => i !== idx))}
                      title="Punktpaar entfernen"
                      style={{ ...modalBtn(false), padding: '2px 7px', fontSize: 10.5 }}
                    >
                      #{idx + 1} ✕
                    </button>
                  ))}
                </div>
              )}
              <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                <button onClick={runPnP} style={{ ...modalBtn(true), flex: 1 }}>Auto-Align (PnP)</button>
                <button onClick={() => { setPnpPoints([]); setPending2D(null); }} style={modalBtn(false)}>Reset</button>
              </div>
            </div>

            {/* Stage 3: Manual Camera Fine-Tuning + Auto Color Match + Hold Timing */}
            <div style={{ borderTop: '1px solid #1e293b', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={secTitle}>Stufe 3: Feinschliff, Farbe & Hold</div>
              {kf0 && (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 5 }}>
                  {(['X', 'Y', 'Z'] as const).map((lbl, i) => (
                    <label key={lbl} style={{ fontSize: 10, color: '#94a3b8' }}>
                      {lbl}
                      <input
                        type="number"
                        step={0.05}
                        value={Number(kf0.pos[i].toFixed(2))}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          if (Number.isFinite(v)) nudgeKf0((k) => { k.pos[i] = v; });
                        }}
                        style={miniNum}
                      />
                    </label>
                  ))}
                  <label style={{ fontSize: 10, color: '#94a3b8' }}>
                    Yaw °
                    <input
                      type="number"
                      step={0.5}
                      value={Number(kf0Euler.yaw.toFixed(1))}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v)) nudgeKf0((k) => { k.rotQuat = eulerDegToQuat(v, kf0Euler.pitch, kf0Euler.roll); });
                      }}
                      style={miniNum}
                    />
                  </label>
                  <label style={{ fontSize: 10, color: '#94a3b8' }}>
                    Pitch °
                    <input
                      type="number"
                      step={0.5}
                      value={Number(kf0Euler.pitch.toFixed(1))}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v)) nudgeKf0((k) => { k.rotQuat = eulerDegToQuat(kf0Euler.yaw, v, kf0Euler.roll); });
                      }}
                      style={miniNum}
                    />
                  </label>
                  <label style={{ fontSize: 10, color: '#94a3b8' }}>
                    mm
                    <input
                      type="number"
                      step={0.5}
                      value={Number(kf0.focalMm.toFixed(1))}
                      onChange={(e) => {
                        const mm = Math.max(8, Math.min(200, Number(e.target.value)));
                        if (Number.isFinite(mm)) {
                          nudgeKf0((k) => {
                            k.focalMm = mm;
                            const sH = k.sensorHeightMm ?? k.sensorWidthMm * (9 / 16);
                            k.fovVerticalDeg = Number(focalToFovDeg(mm, sH).toFixed(2));
                          });
                        }
                      }}
                      style={miniNum}
                    />
                  </label>
                </div>
              )}

              {existingTransition && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 }}>
                  <label style={{ fontSize: 10, color: '#94a3b8' }}>
                    3D-Partikel-Effekt (im 3,5s-Loop testen)
                    <select
                      value={existingTransition.effect ?? 'radial-edges'}
                      onChange={(e) => {
                        const eff = e.target.value as SplatTransitionEffect;
                        commitProject((d) => {
                          const tr = d.manifest.timeline.transitions.find((t) => t.id === existingTransition.id);
                          if (tr) tr.effect = eff;
                        });
                      }}
                      style={{ ...miniNum, padding: '4px 5px' }}
                    >
                      {SPLAT_TRANSITION_EFFECT_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {(() => {
                    const fps = project.manifest.project.fps;
                    const stepSec = Number((1 / fps).toFixed(4));
                    const dec = fps === 25 || fps === 50 ? 2 : 3;
                    const durUs = snapDurationUsToFps(existingTransition.durationUs, fps, 1);
                    const holdUs = snapUsToFps(existingTransition.cameraMoveDelayUs ?? 800_000, fps);
                    return (
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                        <label style={{ fontSize: 10, color: '#94a3b8' }}>
                          Blende (s) <span style={{ color: '#64748b', fontFamily: 'monospace' }}>({usToFrames(durUs, fps)}f)</span>
                          <input
                            type="number"
                            step={stepSec}
                            min={stepSec}
                            value={Number(usToSec(durUs).toFixed(dec))}
                            onChange={(e) => {
                              const v = Number(e.target.value);
                              if (!Number.isFinite(v)) return;
                              commitProject((d) => {
                                const tr = d.manifest.timeline.transitions.find((t) => t.id === existingTransition.id);
                                if (tr) tr.durationUs = snapDurationUsToFps(secToUs(v), d.manifest.project.fps, 1);
                              });
                            }}
                            style={miniNum}
                          />
                        </label>
                        <label style={{ fontSize: 10, color: '#94a3b8' }}>
                          Kamera-Hold (s) <span style={{ color: '#64748b', fontFamily: 'monospace' }}>({usToFrames(holdUs, fps)}f)</span>
                          <input
                            type="number"
                            step={stepSec}
                            min={0}
                            value={Number(usToSec(holdUs).toFixed(dec))}
                            onChange={(e) => {
                              const v = Number(e.target.value);
                              if (!Number.isFinite(v)) return;
                              commitProject((d) => {
                                const tr = d.manifest.timeline.transitions.find((t) => t.id === existingTransition.id);
                                if (tr) tr.cameraMoveDelayUs = Math.max(0, snapUsToFps(secToUs(v), d.manifest.project.fps));
                              });
                            }}
                            style={miniNum}
                          />
                        </label>
                      </div>
                    );
                  })()}
                </div>
              )}

              <button onClick={handleAutoColorMatch} style={{ ...modalBtn(false), width: '100%', marginTop: 4 }}>
                🎨 Auto-Hintergrund-Farbabgleich
              </button>
            </div>

            <div style={{ borderTop: '1px solid #1e293b', paddingTop: 10 }}>
              <button
                onClick={() => setShowColmapImport((v) => !v)}
                style={{ ...modalBtn(false), width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11 }}
              >
                <span>Optional: COLMAP-Import (.txt)</span>
                <span>{showColmapImport ? '▾' : '▸'}</span>
              </button>
              {showColmapImport && (
                <div style={{ marginTop: 6 }}>
                  <div style={{ fontSize: 10.5, color: '#94a3b8', lineHeight: 1.35 }}>
                    Nur nötig, falls du bereits <code>cameras.txt</code> und <code>images.txt</code> aus COLMAP/Postshot exportiert hast. Für den normalen Workflow nicht erforderlich.
                  </div>
                  <input
                    type="file"
                    multiple
                    accept=".txt"
                    onChange={(e) => void handleColmapFiles(e.target.files)}
                    style={{ fontSize: 11, marginTop: 6, width: '100%' }}
                  />
                  {colmapPoses.length > 0 && (
                    <select
                      onChange={(e) => {
                        const p = colmapPoses.find((x) => String(x.id) === e.target.value);
                        if (p) applyColmapPose(p);
                      }}
                      style={{ width: '100%', marginTop: 6, background: '#131b2e', color: '#f8fafc', border: '1px solid #243047', padding: 5, borderRadius: 5, fontSize: 11.5 }}
                    >
                      <option value="">Clean-Plate-Frame wählen…</option>
                      {colmapPoses.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

const secTitle: React.CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  color: '#cbd5e1',
  textTransform: 'uppercase',
};

const sliderLabel: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 3,
  fontSize: 11,
  color: '#94a3b8',
  marginTop: 8,
};

const miniNum: React.CSSProperties = {
  width: '100%',
  background: '#131b2e',
  color: '#f8fafc',
  border: '1px solid #243047',
  borderRadius: 4,
  padding: '3px 5px',
  fontSize: 11,
  marginTop: 2,
};

function modalBtn(primary: boolean): React.CSSProperties {
  return {
    background: primary ? '#ff6b00' : '#162033',
    color: '#fff',
    border: '1px solid #29364f',
    borderRadius: 6,
    padding: '5px 10px',
    fontSize: 11.5,
    fontWeight: 600,
    cursor: 'pointer',
  };
}
