import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  eulerDegToQuat,
  evaluateCameraPath,
  evaluateTimeline,
  quatToEulerDeg,
  rotateVec3ByQuat,
  secToUs,
} from '@splatstage/core';
import { SparkSplatAdapter } from '@splatstage/renderer';
import { useProjectStore } from '../store/projectStore';

export const TopDownView: React.FC = () => {
  const project = useProjectStore((s) => s.project);
  const playheadUs = useProjectStore((s) => s.playheadUs);
  const selectedKeyframeIndex = useProjectStore((s) => s.selectedKeyframeIndex);
  const isActive = useProjectStore((s) => s.workspace === 'cut');
  const setSelectedKeyframeIndex = useProjectStore((s) => s.setSelectedKeyframeIndex);
  const setSelectedClipId = useProjectStore((s) => s.setSelectedClipId);
  const setPlayheadUs = useProjectStore((s) => s.setPlayheadUs);
  const pushUndoSnapshot = useProjectStore((s) => s.pushUndoSnapshot);
  const updateProjectSilent = useProjectStore((s) => s.updateProjectSilent);
  const resolveAssetUrl = useProjectStore((s) => s.resolveAssetUrl);
  const hasAsset = useProjectStore((s) => s.hasAsset);
  const assetRegistry = useProjectStore((s) => s.assetRegistry);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const adapterRef = useRef<SparkSplatAdapter | null>(null);
  const loadedSplatsRef = useRef<Map<string, string>>(new Map());
  const loadingSplatsRef = useRef<Set<string>>(new Set());
  const syncSizeRef = useRef<(() => void) | null>(null);
  const renderScheduledRef = useRef<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const [halfExtent, setHalfExtent] = useState(6.5);
  const [panXZ, setPanXZ] = useState<[number, number]>([0, -2]);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 420, h: 320 });

  const dragRef = useRef<
    | { kind: 'kf'; idx: number; pointerId: number }
    | { kind: 'rotate'; idx: number; pointerId: number }
    | { kind: 'pan'; lastX: number; lastY: number; pointerId: number }
    | null
  >(null);

  const scheduleRender = useCallback(() => {
    if (renderScheduledRef.current !== null) return;
    renderScheduledRef.current = requestAnimationFrame(() => {
      renderScheduledRef.current = null;
      adapterRef.current?.render();
    });
  }, []);

  const frame = evaluateTimeline(project.manifest, playheadUs);
  const activeSplatClip =
    frame.activeSplatClip ??
    project.manifest.timeline.visualTrack.find((c) => c.kind === '3dgs') ??
    null;
  const activeSplat = activeSplatClip
    ? project.manifest.assets.splats[activeSplatClip.assetId]
    : Object.values(project.manifest.assets.splats)[0];

  const sliceY = activeSplat?.heightSliceY ?? 2.3;
  const setSliceY = (val: number) => {
    if (!activeSplat) return;
    updateProjectSilent((d) => {
      const s = d.manifest.assets.splats[activeSplat.id];
      if (s) s.heightSliceY = val;
    });
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    const viewport = viewportRef.current;
    if (!canvas || !viewport) return;
    const adapter = new SparkSplatAdapter();
    adapterRef.current = adapter;

    const syncSize = () => {
      const w = viewport.clientWidth;
      const h = viewport.clientHeight;
      if (w <= 0 || h <= 0) return;
      setViewportSize({ w, h });
      adapter.resize(w, h, Math.min(window.devicePixelRatio || 1, 1.5));
      scheduleRender();
    };
    syncSizeRef.current = syncSize;

    void adapter
      .init(canvas, { splatBudget: 450_000, maxLoadedSplats: 8, onDirty: scheduleRender })
      .then(() => {
        syncSize();
      });

    const ro = new ResizeObserver(syncSize);
    ro.observe(viewport);
    return () => {
      if (renderScheduledRef.current !== null) {
        cancelAnimationFrame(renderScheduledRef.current);
        renderScheduledRef.current = null;
      }
      ro.disconnect();
      syncSizeRef.current = null;
      adapter.dispose();
      adapterRef.current = null;
      loadedSplatsRef.current.clear();
      loadingSplatsRef.current.clear();
    };
  }, [scheduleRender]);

  // Refresh size & redraw when Cut workspace becomes visible again
  useEffect(() => {
    if (isActive) {
      syncSizeRef.current?.();
      scheduleRender();
    }
  }, [isActive, scheduleRender]);

  // Load splat when asset changes (retains up to maxLoadedSplats in RAM for instant switching)
  const activeSplatId = activeSplat?.id ?? null;
  const activeSplatUrl = activeSplat ? resolveAssetUrl(activeSplat.lods.lite.src) : null;
  const activeSplatFormat = activeSplat?.format;
  const activeAlignment = activeSplat?.alignmentMatrix4x4;

  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter) return;
    for (const loadedId of [...loadedSplatsRef.current.keys()]) {
      if (!project.manifest.assets.splats[loadedId]) {
        adapter.unloadSplat(loadedId);
        loadedSplatsRef.current.delete(loadedId);
      }
    }
    if (!activeSplatId || !activeSplatUrl || !activeSplat || !hasAsset(activeSplat.lods.lite.src)) return;
    const alreadyLoaded =
      loadedSplatsRef.current.get(activeSplatId) === activeSplatUrl && adapter.hasLoadedSplat(activeSplatId);
    if (alreadyLoaded) {
      adapter.setActiveSplat(activeSplatId);
      if (activeAlignment) adapter.setAlignmentMatrix(activeSplatId, activeAlignment);
      scheduleRender();
      return;
    }
    if (loadingSplatsRef.current.has(activeSplatId)) return;
    loadingSplatsRef.current.add(activeSplatId);
    void adapter
      .loadSplat(activeSplatId, activeSplatUrl, {
        format: activeSplatFormat,
        alignmentMatrix4x4: activeAlignment,
      })
      .then(() => {
        loadedSplatsRef.current.set(activeSplatId, activeSplatUrl);
        adapter.setActiveSplat(activeSplatId);
        scheduleRender();
      })
      .catch((err) => {
        loadedSplatsRef.current.delete(activeSplatId);
        console.error('[TopDownView] Splat load error:', err);
      })
      .finally(() => {
        loadingSplatsRef.current.delete(activeSplatId);
      });
  }, [activeSplatId, activeSplatUrl, activeSplatFormat, activeAlignment, activeSplat, assetRegistry, hasAsset, project.manifest.assets.splats, scheduleRender]);

  // Sync ortho camera + world-space Height-Slice
  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter) return;
    adapter.setTopDownOrtho(true, panXZ, halfExtent, sliceY);
    scheduleRender();
  }, [panXZ, halfExtent, sliceY, viewportSize, scheduleRender]);

  // Exact world <-> screen transform synchronized 1:1 with SparkSplatAdapter.setTopDownOrtho
  const aspect = Math.max(0.1, viewportSize.w / Math.max(1, viewportSize.h));
  const halfW = halfExtent * aspect;
  const worldToScreen = (x: number, z: number): [number, number] => [
    ((x - (panXZ[0] - halfW)) / (2 * halfW)) * viewportSize.w,
    ((z - (panXZ[1] - halfExtent)) / (2 * halfExtent)) * viewportSize.h,
  ];
  const screenToWorld = (clientX: number, clientY: number): [number, number] => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return [0, 0];
    const u = (clientX - rect.left) / Math.max(1, rect.width);
    const v = (clientY - rect.top) / Math.max(1, rect.height);
    return [
      panXZ[0] - halfW + u * 2 * halfW,
      panXZ[1] - halfExtent + v * 2 * halfExtent,
    ];
  };

  const kfs = activeSplatClip?.cameraPath?.keyframes ?? [];
  const walkable = project.manifest.spatialInteraction.walkableAreas.find(
    (w) => !activeSplat || w.splatId === activeSplat.id,
  );
  const hotspots = (project.manifest.spatialInteraction.hotspots ?? []).filter(
    (h) => !activeSplat || h.splatId === activeSplat.id,
  );

  // Sample spline + onion-skin 0.5s ticks
  const pathPoints: Array<[number, number]> = [];
  const onionTicks: Array<[number, number]> = [];
  if (activeSplatClip?.cameraPath && kfs.length >= 2) {
    const startUs = kfs[0].tRelUs;
    const endUs = kfs[kfs.length - 1].tRelUs;
    for (let i = 0; i <= 48; i++) {
      const t = startUs + ((endUs - startUs) * i) / 48;
      const p = evaluateCameraPath(activeSplatClip.cameraPath, t);
      pathPoints.push(worldToScreen(p.pos[0], p.pos[2]));
    }
    for (let t = startUs; t <= endUs; t += secToUs(0.5)) {
      const p = evaluateCameraPath(activeSplatClip.cameraPath, t);
      onionTicks.push(worldToScreen(p.pos[0], p.pos[2]));
    }
  }

  const camPose =
    frame.cameraPose ??
    (kfs[0] ? { pos: kfs[0].pos, rotQuat: kfs[0].rotQuat, fovVerticalDeg: kfs[0].fovVerticalDeg } : null);
  let camSvg: [number, number] | null = null;
  let aimTipSvg: [number, number] | null = null;
  let frustumPts = '';
  if (camPose) {
    camSvg = worldToScreen(camPose.pos[0], camPose.pos[2]);
    const fwd = rotateVec3ByQuat([0, 0, -1], camPose.rotQuat);
    const yaw = Math.atan2(fwd[0], fwd[2]);
    const halfFov = ((camPose.fovVerticalDeg * 1.35) * Math.PI) / 360;
    const coneLen = 1.8;
    const leftPt = worldToScreen(
      camPose.pos[0] + Math.sin(yaw - halfFov) * coneLen,
      camPose.pos[2] + Math.cos(yaw - halfFov) * coneLen,
    );
    const rightPt = worldToScreen(
      camPose.pos[0] + Math.sin(yaw + halfFov) * coneLen,
      camPose.pos[2] + Math.cos(yaw + halfFov) * coneLen,
    );
    aimTipSvg = worldToScreen(
      camPose.pos[0] + Math.sin(yaw) * coneLen,
      camPose.pos[2] + Math.cos(yaw) * coneLen,
    );
    frustumPts = `${camSvg[0]},${camSvg[1]} ${leftPt[0]},${leftPt[1]} ${rightPt[0]},${rightPt[1]}`;
  }

  // World meter grid lines (every 1m)
  const minGridX = Math.floor(panXZ[0] - halfW);
  const maxGridX = Math.ceil(panXZ[0] + halfW);
  const minGridZ = Math.floor(panXZ[1] - halfExtent);
  const maxGridZ = Math.ceil(panXZ[1] + halfExtent);

  const startRotateAtPlayhead = (e: React.PointerEvent) => {
    e.stopPropagation();
    if (!activeSplatClip?.cameraPath || !camPose) return;
    const tRel = Math.max(0, playheadUs - activeSplatClip.startUs);
    let idx = activeSplatClip.cameraPath.keyframes.findIndex((k) => Math.abs(k.tRelUs - tRel) < 150_000);
    pushUndoSnapshot();
    if (idx === -1) {
      const insertedId = `kf_${Date.now()}`;
      updateProjectSilent((d) => {
        const clip = d.manifest.timeline.visualTrack.find((c) => c.id === activeSplatClip.id);
        if (!clip?.cameraPath) return;
        clip.cameraPath.keyframes.push({
          id: insertedId,
          tRelUs: tRel,
          pos: [Number(camPose.pos[0].toFixed(2)), Number(camPose.pos[1].toFixed(2)), Number(camPose.pos[2].toFixed(2))],
          rotQuat: [...camPose.rotQuat],
          fovVerticalDeg: camPose.fovVerticalDeg,
          sensorWidthMm: 36,
          focalMm: 24,
        });
        clip.cameraPath.keyframes.sort((a, b) => a.tRelUs - b.tRelUs);
        idx = clip.cameraPath.keyframes.findIndex((k) => k.id === insertedId);
      });
    }
    if (idx < 0) return;
    setSelectedClipId(activeSplatClip.id);
    setSelectedKeyframeIndex(idx);
    dragRef.current = { kind: 'rotate', idx, pointerId: e.pointerId };
    svgRef.current?.setPointerCapture(e.pointerId);
  };

  const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    dragRef.current = { kind: 'pan', lastX: e.clientX, lastY: e.clientY, pointerId: e.pointerId };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag) return;

    if (drag.kind === 'pan') {
      const dx = e.clientX - drag.lastX;
      const dy = e.clientY - drag.lastY;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      const worldPerPx = (2 * halfExtent) / Math.max(1, viewportSize.h);
      setPanXZ(([px, pz]) => [px - dx * worldPerPx, pz - dy * worldPerPx]);
      return;
    }

    if (drag.kind === 'rotate' && activeSplatClip) {
      const [wx, wz] = screenToWorld(e.clientX, e.clientY);
      updateProjectSilent((d) => {
        const clip = d.manifest.timeline.visualTrack.find((c) => c.id === activeSplatClip.id);
        const kf = clip?.cameraPath?.keyframes[drag.idx];
        if (!kf) return;
        const dx = wx - kf.pos[0];
        const dz = wz - kf.pos[2];
        if (Math.hypot(dx, dz) <= 0.05) return;
        const newYaw = Number((Math.atan2(-dx, -dz) * (180 / Math.PI)).toFixed(1));
        const prev = quatToEulerDeg(kf.rotQuat);
        kf.rotQuat = eulerDegToQuat(newYaw, prev.pitch, prev.roll);
      });
      return;
    }

    if (drag.kind === 'kf' && activeSplatClip) {
      const [wx, wz] = screenToWorld(e.clientX, e.clientY);
      updateProjectSilent((d) => {
        const clip = d.manifest.timeline.visualTrack.find((c) => c.id === activeSplatClip.id);
        const kf = clip?.cameraPath?.keyframes[drag.idx];
        if (kf) {
          kf.pos[0] = Number(wx.toFixed(2));
          kf.pos[2] = Number(wz.toFixed(2));
        }
      });
    }
  };

  const handleSvgPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (dragRef.current && e.currentTarget.hasPointerCapture(dragRef.current.pointerId)) {
      e.currentTarget.releasePointerCapture(dragRef.current.pointerId);
    }
    dragRef.current = null;
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    setHalfExtent((h) => Math.max(2, Math.min(20, Number((h * Math.exp(e.deltaY * 0.0012)).toFixed(2)))));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, minWidth: 0, overflow: 'hidden', background: '#090d16', borderRight: '1px solid #1e293b' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 10px', borderBottom: '1px solid #1e293b', fontSize: 11.5, flexShrink: 0, gap: 6 }}>
        <span style={{ fontWeight: 700, color: '#cbd5e1', whiteSpace: 'nowrap' }}>TOP-DOWN</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#94a3b8' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
            Decke {sliceY.toFixed(1)}m
            <input
              type="range"
              min={0.5}
              max={4.5}
              step={0.1}
              value={sliceY}
              onChange={(e) => setSliceY(Number(e.target.value))}
              style={{ width: 60 }}
            />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
            Zoom
            <input
              type="range"
              min={2}
              max={18}
              step={0.5}
              value={halfExtent}
              onChange={(e) => setHalfExtent(Number(e.target.value))}
              style={{ width: 52 }}
            />
          </label>
        </div>
      </div>

      <div
        ref={viewportRef}
        onWheel={handleWheel}
        style={{ position: 'relative', flex: 1, minHeight: 0, overflow: 'hidden' }}
      >
        <canvas ref={canvasRef} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }} />
        <svg
          ref={svgRef}
          viewBox={`0 0 ${viewportSize.w} ${viewportSize.h}`}
          onPointerDown={handleSvgPointerDown}
          onPointerMove={handleSvgPointerMove}
          onPointerUp={handleSvgPointerUp}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', cursor: 'grab' }}
        >
          {/* True 1-Meter World Grid */}
          {Array.from({ length: Math.min(40, maxGridX - minGridX + 1) }, (_, i) => minGridX + i).map((gx) => {
            const [sx] = worldToScreen(gx, 0);
            return (
              <line
                key={`gx_${gx}`}
                x1={sx}
                y1={0}
                x2={sx}
                y2={viewportSize.h}
                stroke={gx === 0 ? 'rgba(148,163,184,0.28)' : 'rgba(148,163,184,0.09)'}
                strokeWidth={1}
              />
            );
          })}
          {Array.from({ length: Math.min(40, maxGridZ - minGridZ + 1) }, (_, i) => minGridZ + i).map((gz) => {
            const [, sy] = worldToScreen(0, gz);
            return (
              <line
                key={`gz_${gz}`}
                x1={0}
                y1={sy}
                x2={viewportSize.w}
                y2={sy}
                stroke={gz === 0 ? 'rgba(148,163,184,0.28)' : 'rgba(148,163,184,0.09)'}
                strokeWidth={1}
              />
            );
          })}

          {/* Walkable Area Polygon + Obstacles (holesXZ) */}
          {walkable && walkable.outerPolygonXZ.length >= 3 && (
            <polygon
              points={walkable.outerPolygonXZ.map(([x, z]) => worldToScreen(x, z).join(',')).join(' ')}
              fill="rgba(34, 197, 94, 0.08)"
              stroke="#22c55e"
              strokeWidth={1.6}
              strokeDasharray="5 4"
            />
          )}
          {(walkable?.holesXZ ?? []).map((hole, idx) =>
            hole.length >= 3 ? (
              <polygon
                key={`hole_${idx}`}
                points={hole.map(([x, z]) => worldToScreen(x, z).join(',')).join(' ')}
                fill="rgba(239, 68, 68, 0.22)"
                stroke="#ef4444"
                strokeWidth={1.4}
              />
            ) : null,
          )}

          {/* Hotspots */}
          {hotspots.map((hs) => {
            const [hx, hz] = worldToScreen(hs.position[0], hs.position[2]);
            return (
              <g key={hs.id}>
                <circle cx={hx} cy={hz} r={4.5} fill="#fb923c" stroke="#fff" strokeWidth={1} />
                <text x={hx + 7} y={hz + 3} fill="#fdba74" fontSize={9.5}>
                  ⓘ {hs.title}
                </text>
              </g>
            );
          })}

          {/* Camera Spline Path */}
          {pathPoints.length >= 2 && (
            <polyline
              points={pathPoints.map((p) => p.join(',')).join(' ')}
              fill="none"
              stroke="#38bdf8"
              strokeWidth={2}
            />
          )}

          {/* Onion-Skin 0.5s Speed Ticks */}
          {onionTicks.map(([ox, oz], idx) => (
            <circle key={idx} cx={ox} cy={oz} r={2.2} fill="#7dd3fc" opacity={0.8} />
          ))}

          {/* Live Camera Frustum at Playhead (drag cone or handle to aim Yaw) */}
          {camSvg && (
            <g>
              <polygon
                points={frustumPts}
                fill="rgba(255, 107, 0, 0.24)"
                stroke="#ff6b00"
                strokeWidth={1.2}
                style={{ cursor: 'grab' }}
                onPointerDown={startRotateAtPlayhead}
              >
                <title>Ziehen zum Drehen der Kamera (Yaw)</title>
              </polygon>
              {aimTipSvg && (
                <>
                  <line
                    x1={camSvg[0]}
                    y1={camSvg[1]}
                    x2={aimTipSvg[0]}
                    y2={aimTipSvg[1]}
                    stroke="#ffedd5"
                    strokeWidth={1.2}
                    strokeDasharray="3 2"
                    pointerEvents="none"
                  />
                  <g style={{ cursor: 'grab' }} onPointerDown={startRotateAtPlayhead}>
                    <title>Ziehen zum Drehen der Kamera (Yaw)</title>
                    <circle
                      cx={aimTipSvg[0]}
                      cy={aimTipSvg[1]}
                      r={6.5}
                      fill="#ff6b00"
                      stroke="#fff"
                      strokeWidth={1.8}
                    />
                    <circle cx={aimTipSvg[0]} cy={aimTipSvg[1]} r={2} fill="#fff" pointerEvents="none" />
                  </g>
                </>
              )}
              <circle cx={camSvg[0]} cy={camSvg[1]} r={5} fill="#ff6b00" stroke="#fff" strokeWidth={1.5} pointerEvents="none" />
            </g>
          )}

          {/* Draggable Keyframes */}
          {kfs.map((kf, idx) => {
            const [kx, kz] = worldToScreen(kf.pos[0], kf.pos[2]);
            const selected = selectedKeyframeIndex === idx;
            const eul = quatToEulerDeg(kf.rotQuat);
            return (
              <g
                key={kf.id ?? idx}
                style={{ cursor: 'move' }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  if (activeSplatClip) {
                    setSelectedClipId(activeSplatClip.id);
                    setSelectedKeyframeIndex(idx);
                    setPlayheadUs(activeSplatClip.startUs + kf.tRelUs);
                  }
                  pushUndoSnapshot();
                  dragRef.current = { kind: e.shiftKey ? 'rotate' : 'kf', idx, pointerId: e.pointerId };
                  svgRef.current?.setPointerCapture(e.pointerId);
                }}
              >
                <circle
                  cx={kx}
                  cy={kz}
                  r={selected ? 8 : 6}
                  fill={kf.isMatchCut ? '#f59e0b' : '#2563eb'}
                  stroke="#fff"
                  strokeWidth={1.5}
                />
                <text x={kx + 9} y={kz + 4} fill="#f8fafc" fontSize={10} fontWeight={700}>
                  KF{idx} ({eul.yaw.toFixed(0)}°)
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
};
