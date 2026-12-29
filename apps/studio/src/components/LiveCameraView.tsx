import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  eulerDegToQuat,
  evaluateTimeline,
  formatTimecode,
  frameDurationUs,
  isImageAssetMime,
  quatToEulerDeg,
  rotateVec3ByQuat,
  snapUsToFps,
  type Vec3,
} from '@splatstage/core';
import {
  AudioMixerEngine,
  SingleCanvasCompositor,
  SparkSplatAdapter,
} from '@splatstage/renderer';
import { useProjectStore } from '../store/projectStore';

interface PilotCamera {
  pos: Vec3;
  yaw: number;
  pitch: number;
  roll: number;
  fovVerticalDeg: number;
  focalMm: number;
  sensorWidthMm: number;
}

function wrapAngleDeg(deg: number): number {
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a === -180 && deg > 0) a = 180;
  return a;
}

export const LiveCameraView: React.FC = () => {
  const project = useProjectStore((s) => s.project);
  const playheadUs = useProjectStore((s) => s.playheadUs);
  const isPlaying = useProjectStore((s) => s.isPlaying);
  const pilotMode = useProjectStore((s) => s.pilotMode);
  const isActive = useProjectStore((s) => s.workspace === 'cut');
  const setPlayheadUs = useProjectStore((s) => s.setPlayheadUs);
  const setIsPlaying = useProjectStore((s) => s.setIsPlaying);
  const setPilotMode = useProjectStore((s) => s.setPilotMode);
  const commitProject = useProjectStore((s) => s.commitProject);
  const pushUndoSnapshot = useProjectStore((s) => s.pushUndoSnapshot);
  const updateProjectSilent = useProjectStore((s) => s.updateProjectSilent);
  const setSelectedClipId = useProjectStore((s) => s.setSelectedClipId);
  const setSelectedKeyframeIndex = useProjectStore((s) => s.setSelectedKeyframeIndex);
  const resolveAssetUrl = useProjectStore((s) => s.resolveAssetUrl);
  const hasAsset = useProjectStore((s) => s.hasAsset);
  const assetRegistry = useProjectStore((s) => s.assetRegistry);
  const setMatchCutModalOpen = useProjectStore((s) => s.setMatchCutModalOpen);

  const displayCanvasRef = useRef<HTMLCanvasElement>(null);
  const splatCanvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const adapterRef = useRef<SparkSplatAdapter | null>(null);
  const compositorRef = useRef<SingleCanvasCompositor | null>(null);
  const audioRef = useRef<AudioMixerEngine | null>(null);
  const loadedSplatsRef = useRef<Map<string, string>>(new Map());
  const loadingSplatsRef = useRef<Set<string>>(new Set());
  const boundVideoSrcRef = useRef<string | null>(null);
  const boundImageSrcRef = useRef<string | null>(null);
  const renderScheduledRef = useRef<number | null>(null);
  const syncSizeRef = useRef<(() => void) | null>(null);

  const [safeFrame, setSafeFrame] = useState<'16:9' | '9:16'>('16:9');
  const [showFps, setShowFps] = useState(true);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 640, h: 360 });
  const [directRotHud, setDirectRotHud] = useState<{ yaw: number; pitch: number } | null>(null);
  const pilotCamRef = useRef<PilotCamera | null>(null);
  const directRotHudTextRef = useRef<HTMLSpanElement>(null);
  const fpsBadgeRef = useRef<HTMLSpanElement>(null);
  const fpsTimesRef = useRef<number[]>([]);
  const fpsLastUpdateRef = useRef(0);
  const emaRenderMsRef = useRef(0);

  const pilotDragRef = useRef<{ active: boolean; lastX: number; lastY: number } | null>(null);
  const directRotDragRef = useRef<{
    clipId: string;
    kfIndex: number;
    lastX: number;
    lastY: number;
    yaw: number;
    pitch: number;
    roll: number;
    pointerId: number;
  } | null>(null);
  const keysHeldRef = useRef<Set<string>>(new Set());

  const frame = evaluateTimeline(project.manifest, playheadUs);
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  // Render composite frame safely on demand (called by state updates, video seeked/loadeddata, and Spark onDirty)
  const renderCompositeNow = useCallback(() => {
    const adapter = adapterRef.current;
    const compositor = compositorRef.current;
    const splatC = splatCanvasRef.current;
    const disp = displayCanvasRef.current;
    const vid = videoRef.current;
    if (!adapter || !compositor || !splatC || !disp) return;

    const f = frameRef.current;
    const manifest = useProjectStore.getState().project.manifest;
    const activePilot = useProjectStore.getState().pilotMode ? pilotCamRef.current : null;
    const activeRotDrag = directRotDragRef.current;
    const t0 = performance.now();

    if (f.activeSplatId) {
      const asset = manifest.assets.splats[f.activeSplatId];
      if (asset) {
        adapter.setActiveSplat(asset.id);
        adapter.setAlignmentMatrix(asset.id, asset.alignmentMatrix4x4);
        adapter.setColorMatch(f.colorMatch);
        const pose = activePilot
          ? {
              pos: activePilot.pos,
              rotQuat: eulerDegToQuat(activePilot.yaw, activePilot.pitch, activePilot.roll),
              fovVerticalDeg: activePilot.fovVerticalDeg,
            }
          : activeRotDrag && f.cameraPose
            ? {
                ...f.cameraPose,
                rotQuat: eulerDegToQuat(activeRotDrag.yaw, activeRotDrag.pitch, activeRotDrag.roll),
              }
            : f.cameraPose;
        if (pose) {
          adapter.setCamera(pose, (disp.clientWidth || 1280) / Math.max(1, disp.clientHeight || 720));
        }
        adapter.setTransitionEffect?.(
          activePilot ? 'dissolve' : f.transitionEffect,
          activePilot ? 1 : f.transitionProgress,
          pose?.pos,
        );
        adapter.render();
      }
    }

    const activeVidAsset = f.activeVideoClip
      ? manifest.assets.videos[f.activeVideoClip.assetId]
      : undefined;
    const isActiveImage = isImageAssetMime(activeVidAsset?.mime);
    compositor.render({
      videoElement: f.activeVideoClip ? (isActiveImage ? imageRef.current : vid) : null,
      splatCanvas: splatC,
      splatWeight: activePilot ? 1 : f.splatWeight,
      transitionEffect: activePilot ? 'dissolve' : f.transitionEffect,
      transitionProgress: activePilot ? 1 : f.transitionProgress,
      fadeBlack: f.fadeBlackWeight,
      k1Undistort: f.activeVideoClip?.k1Undistort ?? 0,
      frameOpenProgress: f.frameOpenProgress,
      isPortraitViewport: safeFrame === '9:16',
    });

    const now = performance.now();
    const renderMs = now - t0;
    emaRenderMsRef.current = emaRenderMsRef.current > 0 ? emaRenderMsRef.current * 0.8 + renderMs * 0.2 : renderMs;
    const times = fpsTimesRef.current;
    times.push(now);
    const cutoff = now - 1000;
    while (times.length > 0 && times[0] < cutoff) {
      times.shift();
    }
    const badge = fpsBadgeRef.current;
    if (badge && now - fpsLastUpdateRef.current >= 180) {
      fpsLastUpdateRef.current = now;
      const fps = times.length;
      badge.textContent = `${fps} FPS · ${Math.round(emaRenderMsRef.current)} ms`;
      badge.style.color = fps >= 45 ? '#4ade80' : fps >= 24 ? '#facc15' : '#f87171';
    }
  }, [safeFrame]);

  const scheduleCompositeRender = useCallback(() => {
    if (renderScheduledRef.current !== null) return;
    renderScheduledRef.current = requestAnimationFrame(() => {
      renderScheduledRef.current = null;
      renderCompositeNow();
    });
  }, [renderCompositeNow]);

  useEffect(() => {
    const disp = displayCanvasRef.current;
    const splatC = splatCanvasRef.current;
    const viewport = viewportRef.current;
    const vid = videoRef.current;
    if (!disp || !splatC || !viewport) return;

    const adapter = new SparkSplatAdapter();
    const compositor = new SingleCanvasCompositor();
    const audio = new AudioMixerEngine();
    adapterRef.current = adapter;
    compositorRef.current = compositor;
    audioRef.current = audio;

    compositor.init(disp);
    const syncSize = () => {
      const w = viewport.clientWidth;
      const h = viewport.clientHeight;
      if (w <= 0 || h <= 0) return;
      setViewportSize({ w, h });
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      adapter.resize(w, h, dpr);
      compositor.resize(w, h, dpr);
      scheduleCompositeRender();
    };
    syncSizeRef.current = syncSize;

    void adapter
      .init(splatC, { splatBudget: 800_000, maxLoadedSplats: 8, onDirty: scheduleCompositeRender })
      .then(() => {
        syncSize();
      });

    const onVidReady = () => scheduleCompositeRender();
    vid?.addEventListener('loadeddata', onVidReady);
    vid?.addEventListener('seeked', onVidReady);
    vid?.addEventListener('canplay', onVidReady);

    const ro = new ResizeObserver(syncSize);
    ro.observe(viewport);

    return () => {
      if (renderScheduledRef.current !== null) {
        cancelAnimationFrame(renderScheduledRef.current);
        renderScheduledRef.current = null;
      }
      vid?.removeEventListener('loadeddata', onVidReady);
      vid?.removeEventListener('seeked', onVidReady);
      vid?.removeEventListener('canplay', onVidReady);
      ro.disconnect();
      syncSizeRef.current = null;
      compositor.dispose();
      adapter.dispose();
      audio.dispose();
      adapterRef.current = null;
      compositorRef.current = null;
      audioRef.current = null;
      loadedSplatsRef.current.clear();
      loadingSplatsRef.current.clear();
      boundVideoSrcRef.current = null;
      boundImageSrcRef.current = null;
    };
  }, [scheduleCompositeRender]);

  // Register & prune audio tracks
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const valid = new Set(Object.keys(project.manifest.assets.audio));
    audio.pruneTracks(valid);
    for (const [id, aud] of Object.entries(project.manifest.assets.audio)) {
      audio.registerTrack(id, resolveAssetUrl(aud.src), aud.category, Boolean(aud.loopRangeUs));
    }
  }, [project.manifest.assets.audio, resolveAssetUrl]);

  // Playback RAF tick (locked to project fps so playback only emits exact frame boundaries)
  useEffect(() => {
    if (!isPlaying) return;
    audioRef.current?.ensureContext();
    let last = performance.now();
    let raf = 0;
    let accUs = useProjectStore.getState().playheadUs;
    let lastSnappedUs = accUs;
    const step = (now: number) => {
      const dtUs = Math.round(Math.min(100, now - last) * 1000);
      last = now;
      const state = useProjectStore.getState();
      const fps = state.project.manifest.project.fps;
      const dur = state.project.manifest.project.durationUs;
      const cur = state.playheadUs;
      if (Math.abs(cur - lastSnappedUs) > frameDurationUs(fps)) {
        accUs = cur;
        lastSnappedUs = cur;
      }
      accUs = Math.min(dur, accUs + dtUs);
      const snapped = Math.min(dur, snapUsToFps(accUs, fps));
      if (accUs >= dur) {
        setPlayheadUs(snapUsToFps(dur, fps));
        setIsPlaying(false);
        return;
      }
      if (snapped !== lastSnappedUs) {
        lastSnappedUs = snapped;
        setPlayheadUs(snapped);
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, setPlayheadUs, setIsPlaying]);

  // Pause playback & audio when switching away from Cut workspace; refresh sizes when returning
  useEffect(() => {
    if (!isActive) {
      if (isPlayingRef.current) setIsPlaying(false);
      if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
      audioRef.current?.syncFrame([], false, false, 'pause');
      keysHeldRef.current.clear();
    } else {
      syncSizeRef.current?.();
      scheduleCompositeRender();
    }
  }, [isActive, setIsPlaying, scheduleCompositeRender]);

  // Load splat / video / sync audio whenever active frame changes
  useEffect(() => {
    const adapter = adapterRef.current;
    const vid = videoRef.current;
    if (!adapter) return;

    // Prune deleted splats from RAM cache map
    for (const loadedId of [...loadedSplatsRef.current.keys()]) {
      if (!project.manifest.assets.splats[loadedId]) {
        adapter.unloadSplat(loadedId);
        loadedSplatsRef.current.delete(loadedId);
      }
    }

    const syncMedia = async () => {
      if (frame.activeSplatId) {
        const asset = project.manifest.assets.splats[frame.activeSplatId];
        if (asset && hasAsset(asset.lods.lite.src)) {
          const url = resolveAssetUrl(asset.lods.lite.src);
          const alreadyLoaded = loadedSplatsRef.current.get(asset.id) === url && adapter.hasLoadedSplat(asset.id);
          if (alreadyLoaded) {
            adapter.setActiveSplat(asset.id);
            adapter.setAlignmentMatrix(asset.id, asset.alignmentMatrix4x4);
          } else if (!loadingSplatsRef.current.has(asset.id)) {
            loadingSplatsRef.current.add(asset.id);
            try {
              await adapter.loadSplat(asset.id, url, {
                format: asset.format,
                alignmentMatrix4x4: asset.alignmentMatrix4x4,
              });
              loadedSplatsRef.current.set(asset.id, url);
              adapter.setActiveSplat(asset.id);
            } catch (err) {
              loadedSplatsRef.current.delete(asset.id);
              console.error('[LiveCameraView] Splat load error:', err);
            } finally {
              loadingSplatsRef.current.delete(asset.id);
            }
          }
        }
      }

      if (frame.activeVideoClip) {
        const vAsset = project.manifest.assets.videos[frame.activeVideoClip.assetId];
        if (vAsset && hasAsset(vAsset.src)) {
          const url = resolveAssetUrl(vAsset.src);
          if (isImageAssetMime(vAsset.mime)) {
            if (vid && !vid.paused) vid.pause();
            if (imageRef.current && (boundImageSrcRef.current !== url || !imageRef.current.complete)) {
              boundImageSrcRef.current = url;
              const imgEl = imageRef.current;
              imgEl.src = url;
              if (typeof imgEl.decode === 'function') {
                void imgEl.decode().then(() => scheduleCompositeRender()).catch(() => scheduleCompositeRender());
              }
            }
          } else if (vid) {
            if (boundVideoSrcRef.current !== url) {
              boundVideoSrcRef.current = url;
              vid.src = url;
            }
            vid.muted = vAsset.hasAudio === false || !isPlaying;
            const tSec = frame.activeVideoTimeUs / 1_000_000;
            if (Math.abs(vid.currentTime - tSec) > 0.14 && vid.readyState >= 1) {
              vid.currentTime = tSec;
            }
            if (isPlaying && vid.paused && vid.readyState >= 2) {
              void vid.play().catch(() => undefined);
            } else if (!isPlaying && !vid.paused) {
              vid.pause();
            }
          }
        }
      } else if (vid && !vid.paused) {
        vid.pause();
      }

      audioRef.current?.syncFrame(frame.activeAudio, isPlaying, false, 'pause');
      scheduleCompositeRender();
    };

    void syncMedia();
  }, [frame, isPlaying, project.manifest, assetRegistry, hasAsset, resolveAssetUrl, scheduleCompositeRender]);

  // Initialize Pilot Camera when toggling Pilot Mode ON
  const togglePilotMode = () => {
    if (!pilotMode) {
      const pose = frame.cameraPose;
      if (pose) {
        const eul = quatToEulerDeg(pose.rotQuat);
        pilotCamRef.current = {
          pos: [...pose.pos],
          yaw: eul.yaw,
          pitch: eul.pitch,
          roll: eul.roll,
          fovVerticalDeg: pose.fovVerticalDeg,
          focalMm: pose.focalMm,
          sensorWidthMm: pose.sensorWidthMm,
        };
      }
      setIsPlaying(false);
      setPilotMode(true);
      scheduleCompositeRender();
    } else {
      pilotCamRef.current = null;
      setPilotMode(false);
      scheduleCompositeRender();
    }
  };

  const commitPilotKeyframe = useCallback(() => {
    const clip = frameRef.current.activeSplatClip;
    const cam = pilotCamRef.current;
    if (!clip || !cam) return;
    const state = useProjectStore.getState();
    const tRel = Math.max(0, snapUsToFps(state.playheadUs - clip.startUs, state.project.manifest.project.fps));
    commitProject((d) => {
      const target = d.manifest.timeline.visualTrack.find((c) => c.id === clip.id);
      if (!target?.cameraPath) return;
      const existing = target.cameraPath.keyframes.find((k) => Math.abs(k.tRelUs - tRel) < 100_000);
      const nextPos: Vec3 = [
        Number(cam.pos[0].toFixed(2)),
        Number(cam.pos[1].toFixed(2)),
        Number(cam.pos[2].toFixed(2)),
      ];
      const nextRot = eulerDegToQuat(cam.yaw, cam.pitch, cam.roll);
      if (existing) {
        existing.pos = nextPos;
        existing.rotQuat = nextRot;
        existing.fovVerticalDeg = cam.fovVerticalDeg;
        existing.focalMm = cam.focalMm;
      } else {
        target.cameraPath.keyframes.push({
          id: `kf_${Date.now()}`,
          tRelUs: tRel,
          pos: nextPos,
          rotQuat: nextRot,
          fovVerticalDeg: cam.fovVerticalDeg,
          sensorWidthMm: cam.sensorWidthMm,
          focalMm: cam.focalMm,
        });
        target.cameraPath.keyframes.sort((a, b) => a.tRelUs - b.tRelUs);
      }
    });
  }, [commitProject]);

  // Smooth RAF WASD + Q/E + K (commit keyframe) loop in Pilot Mode
  useEffect(() => {
    if (!pilotMode || !isActive) return;
    let raf = 0;
    let last = performance.now();

    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE'].includes(e.code)) {
        e.preventDefault();
        keysHeldRef.current.add(e.code);
      } else if (e.code === 'KeyK') {
        e.preventDefault();
        commitPilotKeyframe();
      } else if (e.code === 'Escape') {
        pilotCamRef.current = null;
        setPilotMode(false);
        scheduleCompositeRender();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      keysHeldRef.current.delete(e.code);
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      const held = keysHeldRef.current;
      if (held.size > 0 && pilotCamRef.current) {
        const cur = pilotCamRef.current;
        const q = eulerDegToQuat(cur.yaw, cur.pitch, 0);
        const fwd = rotateVec3ByQuat([0, 0, -1], q);
        const right = rotateVec3ByQuat([1, 0, 0], q);
        let vx = 0, vy = 0, vz = 0;
        const speed = 2.8;
        if (held.has('KeyW')) { vx += fwd[0]; vy += fwd[1]; vz += fwd[2]; }
        if (held.has('KeyS')) { vx -= fwd[0]; vy -= fwd[1]; vz -= fwd[2]; }
        if (held.has('KeyD')) { vx += right[0]; vz += right[2]; }
        if (held.has('KeyA')) { vx -= right[0]; vz -= right[2]; }
        if (held.has('KeyE')) vy += 1;
        if (held.has('KeyQ')) vy -= 1;

        cur.pos = [
          cur.pos[0] + vx * speed * dt,
          cur.pos[1] + vy * speed * dt,
          cur.pos[2] + vz * speed * dt,
        ];
        scheduleCompositeRender();
      }
      raf = requestAnimationFrame(tick);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      keysHeldRef.current.clear();
    };
  }, [pilotMode, isActive, commitPilotKeyframe, setPilotMode, scheduleCompositeRender]);

  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (pilotMode) {
      pilotDragRef.current = { active: true, lastX: e.clientX, lastY: e.clientY };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    const activeClip = frame.activeSplatClip;
    const pose = frame.cameraPose;
    if (!activeClip?.cameraPath || !pose) return;
    if (isPlaying) setIsPlaying(false);

    const tRel = Math.max(0, playheadUs - activeClip.startUs);
    let kfIndex = activeClip.cameraPath.keyframes.findIndex((k) => Math.abs(k.tRelUs - tRel) < 150_000);
    pushUndoSnapshot();
    if (kfIndex === -1) {
      const insertedId = `kf_${Date.now()}`;
      updateProjectSilent((d) => {
        const clip = d.manifest.timeline.visualTrack.find((c) => c.id === activeClip.id);
        if (!clip?.cameraPath) return;
        clip.cameraPath.keyframes.push({
          id: insertedId,
          tRelUs: tRel,
          pos: [Number(pose.pos[0].toFixed(2)), Number(pose.pos[1].toFixed(2)), Number(pose.pos[2].toFixed(2))],
          rotQuat: [...pose.rotQuat],
          fovVerticalDeg: pose.fovVerticalDeg,
          sensorWidthMm: pose.sensorWidthMm ?? 36,
          focalMm: pose.focalMm ?? 24,
        });
        clip.cameraPath.keyframes.sort((a, b) => a.tRelUs - b.tRelUs);
        kfIndex = clip.cameraPath.keyframes.findIndex((k) => k.id === insertedId);
      });
    }
    if (kfIndex < 0) return;

    setSelectedClipId(activeClip.id);
    setSelectedKeyframeIndex(kfIndex);
    const updatedClip = useProjectStore
      .getState()
      .project.manifest.timeline.visualTrack.find((c) => c.id === activeClip.id);
    const targetKf = updatedClip?.cameraPath?.keyframes[kfIndex];
    const eul = quatToEulerDeg(targetKf?.rotQuat ?? pose.rotQuat);
    const yaw = Number(eul.yaw.toFixed(1));
    const pitch = Number(eul.pitch.toFixed(1));

    directRotDragRef.current = {
      clipId: activeClip.id,
      kfIndex,
      lastX: e.clientX,
      lastY: e.clientY,
      yaw,
      pitch,
      roll: eul.roll,
      pointerId: e.pointerId,
    };
    setDirectRotHud({ yaw, pitch });
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = pilotDragRef.current;
    if (drag?.active && pilotMode && pilotCamRef.current) {
      const dx = e.clientX - drag.lastX;
      const dy = e.clientY - drag.lastY;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      const cur = pilotCamRef.current;
      cur.yaw = cur.yaw - dx * 0.24;
      cur.pitch = Math.max(-85, Math.min(85, cur.pitch - dy * 0.2));
      scheduleCompositeRender();
      return;
    }

    const rotDrag = directRotDragRef.current;
    if (!rotDrag) return;
    const dx = e.clientX - rotDrag.lastX;
    const dy = e.clientY - rotDrag.lastY;
    rotDrag.lastX = e.clientX;
    rotDrag.lastY = e.clientY;
    rotDrag.yaw = wrapAngleDeg(rotDrag.yaw - dx * 0.24);
    rotDrag.pitch = Math.max(-85, Math.min(85, rotDrag.pitch - dy * 0.2));
    if (directRotHudTextRef.current) {
      directRotHudTextRef.current.textContent = `Kamera drehen · Yaw ${rotDrag.yaw.toFixed(1)}° · Pitch ${rotDrag.pitch.toFixed(1)}°`;
    }
    scheduleCompositeRender();
  };

  const handleViewportPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const rotDrag = directRotDragRef.current;
    if ((pilotDragRef.current || rotDrag) && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (rotDrag) {
      const nextYaw = Number(rotDrag.yaw.toFixed(1));
      const nextPitch = Number(rotDrag.pitch.toFixed(1));
      updateProjectSilent((d) => {
        const clip = d.manifest.timeline.visualTrack.find((c) => c.id === rotDrag.clipId);
        const kf = clip?.cameraPath?.keyframes[rotDrag.kfIndex];
        if (!kf) return;
        kf.rotQuat = eulerDegToQuat(nextYaw, nextPitch, rotDrag.roll);
      });
    }
    pilotDragRef.current = null;
    directRotDragRef.current = null;
    setDirectRotHud(null);
  };

  // Exact 9:16 vs 16:9 Safe Frame dimensions
  const safeBoxW = safeFrame === '9:16' ? Math.min(viewportSize.w - 20, viewportSize.h * 0.88 * (9 / 16)) : viewportSize.w * 0.9;
  const safeBoxH = safeFrame === '9:16' ? viewportSize.h * 0.88 : Math.min(viewportSize.h * 0.86, (viewportSize.w * 0.9) * (9 / 16));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, minWidth: 0, overflow: 'hidden', background: '#070a10', borderRight: '1px solid #1e293b' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 10px', borderBottom: '1px solid #1e293b', fontSize: 11.5, flexShrink: 0, gap: 6 }}>
        <span style={{ fontWeight: 700, color: '#cbd5e1', whiteSpace: 'nowrap' }}>3D LIVE-KAMERA</span>
        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
          <button onClick={() => setSafeFrame((s) => (s === '16:9' ? '9:16' : '16:9'))} style={btnStyle(safeFrame === '9:16')}>
            Frame {safeFrame}
          </button>
          <button
            onClick={() => setShowFps((v) => !v)}
            style={btnStyle(showFps)}
            title="FPS-Anzeige oben links ein-/ausschalten"
          >
            FPS
          </button>
          <button
            onClick={togglePilotMode}
            style={btnStyle(pilotMode)}
            title="Maus ziehen = Umsehen, WASD/Q/E = Fliegen, K = Keyframe setzen"
          >
            {pilotMode ? 'Pilot AN' : 'Pilot'}
          </button>
          {pilotMode && (
            <button onClick={commitPilotKeyframe} style={{ ...btnStyle(true), background: '#2563eb' }}>
              ◆ Keyframe (K)
            </button>
          )}
          <button onClick={() => setMatchCutModalOpen(true)} style={btnStyle(true)}>
            ⊕ Match-Cut
          </button>
        </div>
      </div>

      <div
        ref={viewportRef}
        onPointerDown={handleViewportPointerDown}
        onPointerMove={handleViewportPointerMove}
        onPointerUp={handleViewportPointerUp}
        onPointerCancel={handleViewportPointerUp}
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
          cursor: directRotHud ? 'grabbing' : pilotMode || frame.activeSplatClip ? 'grab' : 'default',
        }}
      >
        <canvas ref={displayCanvasRef} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }} />
        <canvas ref={splatCanvasRef} width={960} height={540} style={{ display: 'none' }} />
        <video ref={videoRef} playsInline muted style={{ display: 'none' }} />
        <img ref={imageRef} crossOrigin="anonymous" onLoad={scheduleCompositeRender} style={{ display: 'none' }} alt="" />

        {/* Accurate Safe Frame Overlay */}
        <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', display: 'grid', placeItems: 'center' }}>
          <div
            style={{
              width: Math.max(40, Math.round(safeBoxW)),
              height: Math.max(40, Math.round(safeBoxH)),
              border: '1px dashed rgba(255, 255, 255, 0.35)',
              position: 'relative',
            }}
          />
        </div>

        {/* Live V2 Overlays Preview */}
        {frame.activeOverlays.map((ov) => (
          <div
            key={ov.id}
            style={{
              position: 'absolute',
              left: ov.position === 'bottom-center' ? '50%' : 12,
              transform: ov.position === 'bottom-center' ? 'translateX(-50%)' : undefined,
              top: ov.position === 'top-left' ? 38 : undefined,
              bottom: ov.position === 'top-left' ? undefined : 34,
              background: 'rgba(12,17,27,0.82)',
              borderLeft: '3px solid #ff6b00',
              borderRadius: 5,
              padding: '5px 10px',
              pointerEvents: 'none',
            }}
          >
            <div style={{ fontSize: 11.5, fontWeight: 700, color: '#f8fafc' }}>{ov.title}</div>
            {ov.subtitle && <div style={{ fontSize: 10.5, color: '#cbd5e1' }}>{ov.subtitle}</div>}
          </div>
        ))}

        {/* Live Subtitles Preview */}
        {frame.activeSubtitles.length > 0 && (
          <div
            style={{
              position: 'absolute',
              bottom: 8,
              left: '50%',
              transform: 'translateX(-50%)',
              background: 'rgba(0,0,0,0.78)',
              padding: '3px 9px',
              borderRadius: 5,
              fontSize: 11.5,
              color: '#f8fafc',
              maxWidth: '88%',
              textAlign: 'center',
              pointerEvents: 'none',
            }}
          >
            {frame.activeSubtitles.map((c) => c.text).join(' ')}
          </div>
        )}

        {/* HUD */}
        <div
          style={{
            position: 'absolute',
            top: 8,
            left: 10,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            pointerEvents: 'none',
          }}
        >
          {showFps && (
            <span
              ref={fpsBadgeRef}
              style={{
                background: 'rgba(10, 15, 26, 0.88)',
                border: '1px solid rgba(255,255,255,0.16)',
                borderRadius: 6,
                padding: '4px 8px',
                fontSize: 11,
                fontFamily: 'monospace',
                fontWeight: 700,
                color: '#4ade80',
              }}
            >
              -- FPS
            </span>
          )}
          <div
            style={{
              background: 'rgba(10, 15, 26, 0.84)',
              border: '1px solid rgba(255,255,255,0.12)',
              borderRadius: 6,
              padding: '4px 8px',
              fontSize: 11,
              color: '#e2e8f0',
            }}
          >
            {formatTimecode(playheadUs, project.manifest.project.fps)} ·{' '}
            {pilotMode ? (
              'PILOT: Ziehen = Umsehen · WASD/Q/E = Fliegen · K = Keyframe'
            ) : directRotHud ? (
              <span ref={directRotHudTextRef}>
                Kamera drehen · Yaw {directRotHud.yaw.toFixed(1)}° · Pitch {directRotHud.pitch.toFixed(1)}°
              </span>
            ) : frame.cameraPose ? (
              `${frame.cameraPose.focalMm.toFixed(1)} mm (${frame.cameraPose.fovVerticalDeg.toFixed(1)}°) · Ziehen = Drehen`
            ) : (
              '2D-Video'
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

function btnStyle(active: boolean): React.CSSProperties {
  return {
    background: active ? '#ff6b00' : '#131b2e',
    color: '#fff',
    border: '1px solid #243047',
    borderRadius: 5,
    padding: '3px 8px',
    fontSize: 11,
    fontWeight: 600,
    cursor: 'pointer',
  };
}
