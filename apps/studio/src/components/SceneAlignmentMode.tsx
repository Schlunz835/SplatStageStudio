import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_COLOR_MATCH,
  IDENTITY_MAT4,
  computeFloorAlignmentMatrix,
  computeNorthAlignmentMatrix,
  computePointPairAlignmentMatrix,
  computeScaleAdjustedMatrix,
  decomposeMat4ToTRS,
  eulerDegToQuat,
  inspectPlyBlobHeader,
  lookAtQuat,
  mat4FromTRS,
  mat4Multiply,
  normalizePlyForSpark,
  quatToEulerDeg,
  rotateVec3ByQuat,
  secToUs,
  type Mat4Tuple,
  type Vec2,
  type Vec3,
  type WalkableArea,
} from '@splatstage/core';
import { SparkSplatAdapter, type DebugMarker3D, type SplatBounds } from '@splatstage/renderer';
import { useProjectStore } from '../store/projectStore';

type ViewMode = '3d' | 'topdown';
type ToolMode = 'navigate' | 'poly' | 'hole';
type PickWorkflow =
  | { kind: 'none' }
  | { kind: 'floor'; pts: Vec3[] }
  | { kind: 'scale'; pts: Vec3[] }
  | { kind: 'north'; pts: Vec3[] }
  | { kind: 'align-src'; targetId: string; srcPts: Vec3[]; tgtPts: Vec3[] }
  | { kind: 'align-tgt'; targetId: string; srcPts: Vec3[]; tgtPts: Vec3[] };

interface DragHandle {
  kind: 'outer' | 'hole';
  holeIdx?: number;
  ptIdx: number;
  pointerId: number;
}

function computeMinimapRectFromPolygon(poly: Vec2[]): { minX: number; minZ: number; maxX: number; maxZ: number } | null {
  if (poly.length < 3) return null;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of poly) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const pad = 1.2;
  return { minX: minX - pad, minZ: minZ - pad, maxX: maxX + pad, maxZ: maxZ + pad };
}

function inferShDegreeFromFRest(fRestCount: number): 0 | 1 | 2 | 3 {
  if (fRestCount >= 45) return 3;
  if (fRestCount >= 24) return 2;
  if (fRestCount >= 9) return 1;
  return 0;
}

async function preparePlyUpload(
  file: File,
  onStatus: (text: string) => void
): Promise<
  | { error: string }
  | {
      fileToLoad: File;
      ext: 'ply' | 'spz';
      vertexCount: number;
      shDegree: 0 | 1 | 2 | 3;
      summary?: string;
    }
> {
  const info = await inspectPlyBlobHeader(file);
  if (info.fatalError) {
    return { error: info.fatalError };
  }
  if (info.detectedFormat === 'spz') {
    return {
      fileToLoad: file,
      ext: 'spz',
      vertexCount: info.vertexCount ?? 450_000,
      shDegree: 0,
      summary: info.summary,
    };
  }

  let fileToLoad = file;
  let vertexCount = info.vertexCount ?? 450_000;
  let shDegree: 0 | 1 | 2 | 3 = inferShDegreeFromFRest(info.fRestCount);
  let summary = info.summary;

  if (info.needsNormalization) {
    const reasonText = info.normalizationReason ? ` (${info.normalizationReason})` : '';
    onStatus(`Optimiere "${file.name}" für 3D-Viewer${reasonText}: 0%…`);
    let lastShownPct = -1;
    const norm = await normalizePlyForSpark(file, info, {
      onProgress: (p) => {
        if (p.percent === lastShownPct || (p.percent < 100 && p.percent % 5 !== 0)) return;
        lastShownPct = p.percent;
        onStatus(
          `Optimiere "${file.name}" für 3D-Viewer: ${p.percent}% (${p.writtenVertices.toLocaleString('de-DE')} Splats)…`
        );
      },
    });
    fileToLoad = new File([norm.blob], file.name, { type: 'application/octet-stream' });
    vertexCount = norm.vertexCount;
    shDegree = norm.shDegree;
    const normMb = (norm.blob.size / (1024 * 1024)).toFixed(0);
    summary = `Optimiert für Viewer: ${norm.vertexCount.toLocaleString('de-DE')} Splats · SH${norm.shDegree} · ${normMb} MB`;
  }

  return { fileToLoad, ext: 'ply', vertexCount, shDegree, summary };
}

export const SceneAlignmentMode: React.FC = () => {
  const project = useProjectStore((s) => s.project);
  const sceneFocusTab = useProjectStore((s) => s.sceneFocusTab);
  const isActive = useProjectStore((s) => s.workspace === 'scene');
  const setSceneFocusTab = useProjectStore((s) => s.setSceneFocusTab);
  const commitProject = useProjectStore((s) => s.commitProject);
  const pushUndoSnapshot = useProjectStore((s) => s.pushUndoSnapshot);
  const updateProjectSilent = useProjectStore((s) => s.updateProjectSilent);
  const registerAsset = useProjectStore((s) => s.registerAsset);
  const resolveAssetUrl = useProjectStore((s) => s.resolveAssetUrl);
  const hasAsset = useProjectStore((s) => s.hasAsset);
  const assetRegistry = useProjectStore((s) => s.assetRegistry);
  const loadDemoProject = useProjectStore((s) => s.loadDemoProject);
  const setSelectedClipId = useProjectStore((s) => s.setSelectedClipId);

  const splats = Object.values(project.manifest.assets.splats);
  const [selectedSplatId, setSelectedSplatId] = useState<string | null>(splats[0]?.id ?? null);
  const [visibleSplatIds, setVisibleSplatIds] = useState<string[]>(splats[0] ? [splats[0].id] : []);

  useEffect(() => {
    if (splats.length === 0) {
      if (selectedSplatId !== null) setSelectedSplatId(null);
      if (visibleSplatIds.length > 0) setVisibleSplatIds([]);
      return;
    }
    if (!selectedSplatId || !project.manifest.assets.splats[selectedSplatId]) {
      setSelectedSplatId(splats[0].id);
    }
    const validVis = visibleSplatIds.filter((id) => Boolean(project.manifest.assets.splats[id]));
    if (validVis.length === 0) {
      setVisibleSplatIds([splats[0].id]);
    } else if (validVis.length !== visibleSplatIds.length) {
      setVisibleSplatIds(validVis);
    }
  }, [splats.length, selectedSplatId, project.manifest.assets.splats]);

  const activeSplat =
    (selectedSplatId ? project.manifest.assets.splats[selectedSplatId] : undefined) ?? splats[0];

  const walkable = useMemo<WalkableArea | undefined>(
    () =>
      activeSplat
        ? project.manifest.spatialInteraction.walkableAreas.find((w) => w.splatId === activeSplat.id)
        : undefined,
    [project.manifest.spatialInteraction.walkableAreas, activeSplat],
  );

  // Viewport & Adapter refs
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvas3DRef = useRef<HTMLCanvasElement>(null);
  const adapterRef = useRef<SparkSplatAdapter | null>(null);
  const loadedSplatsRef = useRef<Map<string, string>>(new Map());
  const loadingSplatsRef = useRef<Map<string, string>>(new Map());
  const autoFrameIdsRef = useRef<Set<string>>(new Set());
  const plyHeaderInfoRef = useRef<Map<string, string>>(new Map());
  const renderScheduledRef = useRef<number | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const floorplanInputRef = useRef<HTMLInputElement>(null);

  const scheduleRender = useCallback(() => {
    if (renderScheduledRef.current !== null) return;
    renderScheduledRef.current = requestAnimationFrame(() => {
      renderScheduledRef.current = null;
      adapterRef.current?.render();
    });
  }, []);

  const frameSplatInView = useCallback((splatId: string): SplatBounds | null => {
    const bounds = adapterRef.current?.getSplatBounds(splatId) ?? null;
    if (!bounds) return null;
    const dist = Math.max(1.8, Math.min(25, bounds.radius * 1.9));
    const camPos: Vec3 = [
      bounds.center[0] + dist * 0.35,
      bounds.center[1] + dist * 0.25,
      bounds.center[2] + dist,
    ];
    const euler = quatToEulerDeg(lookAtQuat(camPos, bounds.center));
    setCam3D({
      pos: camPos,
      yaw: euler.yaw,
      pitch: Math.max(-80, Math.min(80, euler.pitch)),
    });
    setPanXZ([bounds.center[0], bounds.center[2]]);
    setHalfExtent(Math.max(2.5, Math.min(22, Number((bounds.radius * 1.4).toFixed(1)))));
    return bounds;
  }, []);

  // View & Navigation state
  const [viewMode, setViewMode] = useState<ViewMode>('3d');
  const syncResizeRef = useRef<(() => void) | null>(null);
  const [toolMode, setToolMode] = useState<ToolMode>('navigate');
  const [heatmap, setHeatmap] = useState(false);
  const [showHelpers, setShowHelpers] = useState(true);
  const [halfExtent, setHalfExtent] = useState(6.5);
  const [panXZ, setPanXZ] = useState<[number, number]>([0, -2]);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 960, h: 600 });

  const sliceY = activeSplat?.heightSliceY ?? 2.3;
  const setSliceY = (val: number) => {
    if (!activeSplat) return;
    updateProjectSilent((d) => {
      const s = d.manifest.assets.splats[activeSplat.id];
      if (s) s.heightSliceY = val;
    });
  };

  // 3D free-fly camera state
  const [cam3D, setCam3D] = useState<{ pos: Vec3; yaw: number; pitch: number }>({
    pos: [1.4, 2.0, 3.2],
    yaw: 18,
    pitch: -14,
  });
  const cam3DRef = useRef(cam3D);
  cam3DRef.current = cam3D;
  const keysHeldRef = useRef<Set<string>>(new Set());

  // Multi-Splat & Calibration workflows
  const [workflow, setWorkflow] = useState<PickWorkflow>({ kind: 'none' });
  const [referenceSplatId, setReferenceSplatId] = useState<string>('');
  const [estimateScaleInAlign, setEstimateScaleInAlign] = useState(true);
  const [scaleDistanceM, setScaleDistanceM] = useState(2.1);
  const [activeHoleIdx, setActiveHoleIdx] = useState(0);
  const [floorplanOpacity, setFloorplanOpacity] = useState(0.45);
  const [statusBanner, setStatusBanner] = useState<{ text: string; kind: 'info' | 'success' | 'error' } | null>(null);

  const floorplanUrl = activeSplat?.floorplanImage ? resolveAssetUrl(activeSplat.floorplanImage) : null;

  // Pointer dragging refs
  const navDragRef = useRef<{
    active: boolean;
    moved: boolean;
    mode: 'look' | 'pan3d' | 'pan2d';
    lastX: number;
    lastY: number;
  } | null>(null);
  const polyDragRef = useRef<DragHandle | null>(null);

  useEffect(() => {
    const others = splats.filter((s) => s.id !== activeSplat?.id);
    if (others.length > 0 && (!referenceSplatId || referenceSplatId === activeSplat?.id)) {
      setReferenceSplatId(others[0].id);
    }
  }, [splats.length, activeSplat?.id, referenceSplatId]);

  const activeTrs = useMemo(
    () =>
      activeSplat
        ? decomposeMat4ToTRS(activeSplat.alignmentMatrix4x4)
        : { pos: [0, 0, 0] as Vec3, yaw: 0, pitch: 0, roll: 0, scale: 1 },
    [activeSplat?.alignmentMatrix4x4],
  );

  // Initialize SparkSplatAdapter with onDirty async re-rendering & 8-splat multi-alignment limit
  useEffect(() => {
    const canvas = canvas3DRef.current;
    const viewport = viewportRef.current;
    if (!canvas || !viewport) return;

    const adapter = new SparkSplatAdapter();
    adapterRef.current = adapter;

    const syncResize = () => {
      const w = viewport.clientWidth;
      const h = viewport.clientHeight;
      if (w <= 0 || h <= 0) return;
      setViewportSize({ w, h });
      adapter.resize(w, h, Math.min(window.devicePixelRatio || 1, 1.5));
      scheduleRender();
    };
    syncResizeRef.current = syncResize;

    void adapter
      .init(canvas, {
        splatBudget: 750_000,
        maxLoadedSplats: 8,
        onDirty: scheduleRender,
      })
      .then(() => {
        adapter.setShowHelpers(showHelpers);
        syncResize();
      });

    const ro = new ResizeObserver(syncResize);
    ro.observe(viewport);

    return () => {
      if (renderScheduledRef.current !== null) {
        cancelAnimationFrame(renderScheduledRef.current);
        renderScheduledRef.current = null;
      }
      ro.disconnect();
      syncResizeRef.current = null;
      adapter.dispose();
      adapterRef.current = null;
      loadedSplatsRef.current.clear();
      loadingSplatsRef.current.clear();
    };
  }, [scheduleRender]);

  // Refresh size & redraw when returning to Workspace 1 from hidden tab
  useEffect(() => {
    if (isActive) {
      syncResizeRef.current?.();
      scheduleRender();
    } else {
      keysHeldRef.current.clear();
    }
  }, [isActive, scheduleRender]);

  const splatsSignature = splats
    .map((s) => `${s.id}:${s.lods.lite.src}:${s.format}:${hasAsset(s.lods.lite.src) ? resolveAssetUrl(s.lods.lite.src) : 'offline'}`)
    .join('|');

  // Load any newly imported or visible splats into the adapter & sync transforms
  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter) return;

    const toShow = visibleSplatIds.length > 0 ? visibleSplatIds : activeSplat ? [activeSplat.id] : [];
    if (toShow.length > 0 || splats.length > 0) {
      adapter.setVisibleSplats(toShow);
    }
    adapter.setDensityHeatmap(heatmap);
    adapter.setShowHelpers(showHelpers);
    scheduleRender();

    const syncSplats = async () => {
      for (const s of splats) {
        if (!visibleSplatIds.includes(s.id) && s.id !== activeSplat?.id) continue;
        if (!hasAsset(s.lods.lite.src)) {
          setStatusBanner({
            kind: 'info',
            text: `Lokale Datei "${s.name ?? s.id}" muss nach dem Neuladen erneut verknüpft werden – bitte links neben dem Eintrag auf „↻“ klicken (oder neu importieren).`,
          });
          continue;
        }
        const url = resolveAssetUrl(s.lods.lite.src);
        const key = `${s.format}:${url}`;
        if (loadedSplatsRef.current.get(s.id) === key) {
          if (adapterRef.current === adapter) {
            adapter.setAlignmentMatrix(s.id, s.alignmentMatrix4x4);
          }
          continue;
        }
        if (loadingSplatsRef.current.get(s.id) === key) continue;

        loadingSplatsRef.current.set(s.id, key);
        try {
          await adapter.loadSplat(s.id, url, {
            format: s.format,
            alignmentMatrix4x4: s.alignmentMatrix4x4,
            onProgress: (frac) => {
              if (adapterRef.current !== adapter) return;
              setStatusBanner({
                kind: 'info',
                text: `Lade "${s.name ?? s.id}"… ${Math.round(frac * 100)}%`,
              });
            },
          });
          if (adapterRef.current !== adapter) return;
          loadedSplatsRef.current.set(s.id, key);
          const latestSplat = useProjectStore.getState().project.manifest.assets.splats[s.id];
          adapter.setAlignmentMatrix(s.id, latestSplat?.alignmentMatrix4x4 ?? s.alignmentMatrix4x4);

          const realCount = adapter.getSplatCount(s.id);
          if (realCount > 0 && (latestSplat?.lods.lite.splatCount ?? s.lods.lite.splatCount) !== realCount) {
            updateProjectSilent((d) => {
              const target = d.manifest.assets.splats[s.id];
              if (target) target.lods.lite.splatCount = realCount;
            });
          }

          if (autoFrameIdsRef.current.has(s.id)) {
            autoFrameIdsRef.current.delete(s.id);
            const bounds = frameSplatInView(s.id);
            const countLabel = realCount > 0 ? `${realCount.toLocaleString('de-DE')} Splats` : 'geladen';
            const boundsHint = bounds
              ? ` · Zentrum (${bounds.center.map((v) => v.toFixed(1)).join(', ')})`
              : '';
            setStatusBanner({
              kind: 'success',
              text: `"${s.name ?? s.id}" (${countLabel})${boundsHint} im Viewer fokussiert. Falls kopfstehend: rechts „↕ 180° COLMAP-Flip“ klicken.`,
            });
          }
          scheduleRender();
        } catch (err) {
          loadedSplatsRef.current.delete(s.id);
          autoFrameIdsRef.current.delete(s.id);
          const msg = err instanceof Error ? err.message : String(err);
          const headerInfo = plyHeaderInfoRef.current.get(s.id);
          console.error('[SceneAlignmentMode] Splat load error:', err);
          if (adapterRef.current === adapter) {
            setStatusBanner({
              kind: 'error',
              text: `Fehler beim Laden von "${s.name ?? s.id}": ${msg}${headerInfo ? ` (${headerInfo})` : ''}`,
            });
          }
        } finally {
          if (loadingSplatsRef.current.get(s.id) === key) {
            loadingSplatsRef.current.delete(s.id);
          }
        }
      }
    };

    void syncSplats();
  }, [splatsSignature, visibleSplatIds, activeSplat?.id, heatmap, showHelpers, assetRegistry, hasAsset, resolveAssetUrl, scheduleRender, frameSplatInView, updateProjectSilent]);

  // Sync alignment matrix changes immediately
  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter) return;
    for (const s of splats) {
      adapter.setAlignmentMatrix(s.id, s.alignmentMatrix4x4);
    }
    scheduleRender();
  }, [project.manifest.assets.splats, scheduleRender]);

  // Sync 3D pick markers whenever calibration workflow points change
  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter) return;
    const markers: DebugMarker3D[] = [];
    if (workflow.kind === 'floor') {
      workflow.pts.forEach((pos, i) => markers.push({ pos, color: '#22c55e', connectToPrev: i > 0 }));
    } else if (workflow.kind === 'scale') {
      workflow.pts.forEach((pos, i) => markers.push({ pos, color: '#facc15', connectToPrev: i > 0 }));
    } else if (workflow.kind === 'north') {
      workflow.pts.forEach((pos, i) => markers.push({ pos, color: '#38bdf8', connectToPrev: i > 0 }));
    } else if (workflow.kind === 'align-src' || workflow.kind === 'align-tgt') {
      workflow.srcPts.forEach((pos, i) => markers.push({ pos, color: '#ff6b00', connectToPrev: i > 0 }));
      workflow.tgtPts.forEach((pos, i) => markers.push({ pos, color: '#22c55e', connectToPrev: i > 0 }));
    }
    adapter.setMarkers(markers);
    scheduleRender();
  }, [workflow, scheduleRender]);

  // Sync Camera (3D perspective vs Top-Down ortho + world-space Height-Slice)
  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter) return;
    const aspect = Math.max(0.1, viewportSize.w / Math.max(1, viewportSize.h));
    if (viewMode === 'topdown') {
      adapter.setTopDownOrtho(true, panXZ, halfExtent, sliceY);
    } else {
      adapter.setHeightSlice(false, sliceY);
      adapter.setCamera(
        {
          pos: cam3D.pos,
          rotQuat: eulerDegToQuat(cam3D.yaw, cam3D.pitch, 0),
          fovVerticalDeg: 54,
        },
        aspect,
      );
    }
    scheduleRender();
  }, [viewMode, cam3D, panXZ, halfExtent, sliceY, viewportSize, scheduleRender]);

  // WASD + Q/E smooth 3D fly navigation loop
  useEffect(() => {
    if (viewMode !== '3d' || !isActive) return;
    let raf = 0;
    let last = performance.now();

    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE'].includes(e.code)) {
        keysHeldRef.current.add(e.code);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      keysHeldRef.current.delete(e.code);
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      const held = keysHeldRef.current;
      if (held.size > 0) {
        const cur = cam3DRef.current;
        const q = eulerDegToQuat(cur.yaw, cur.pitch, 0);
        const fwd = rotateVec3ByQuat([0, 0, -1], q);
        const right = rotateVec3ByQuat([1, 0, 0], q);
        let vx = 0, vy = 0, vz = 0;
        const speed = 3.2;
        if (held.has('KeyW')) { vx += fwd[0]; vy += fwd[1]; vz += fwd[2]; }
        if (held.has('KeyS')) { vx -= fwd[0]; vy -= fwd[1]; vz -= fwd[2]; }
        if (held.has('KeyD')) { vx += right[0]; vz += right[2]; }
        if (held.has('KeyA')) { vx -= right[0]; vz -= right[2]; }
        if (held.has('KeyE')) vy += 1;
        if (held.has('KeyQ')) vy -= 1;

        setCam3D((prev) => ({
          ...prev,
          pos: [
            prev.pos[0] + vx * speed * dt,
            prev.pos[1] + vy * speed * dt,
            prev.pos[2] + vz * speed * dt,
          ],
        }));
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
  }, [viewMode, isActive]);

  // Exact Top-Down coordinate transforms synchronized with SparkSplatAdapter ortho projection
  const aspect = Math.max(0.1, viewportSize.w / Math.max(1, viewportSize.h));
  const halfW = halfExtent * aspect;
  const worldToScreen = (x: number, z: number): [number, number] => [
    ((x - (panXZ[0] - halfW)) / (2 * halfW)) * viewportSize.w,
    ((z - (panXZ[1] - halfExtent)) / (2 * halfExtent)) * viewportSize.h,
  ];
  const screenToWorldXZ = (clientX: number, clientY: number): Vec2 => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return [0, 0];
    const u = (clientX - rect.left) / Math.max(1, rect.width);
    const v = (clientY - rect.top) / Math.max(1, rect.height);
    const wx = panXZ[0] - halfW + u * 2 * halfW;
    const wz = panXZ[1] - halfExtent + v * 2 * halfExtent;
    return [Number(wx.toFixed(2)), Number(wz.toFixed(2))];
  };

  // Import & Manage Splats directly inside Workspace 1
  const handleImportSplats = async (files: FileList | null) => {
    if (!files) return;
    const addedIds: string[] = [];
    for (const file of Array.from(files)) {
      const lower = file.name.toLowerCase();
      if (!/\.(spz|ply|splat|ksplat|sog|rad)$/.test(lower)) continue;
      let ext = lower.split('.').pop() as 'spz' | 'ply' | 'splat' | 'ksplat' | 'sog' | 'rad';
      const id = `splat_${Date.now()}_${Math.floor(Math.random() * 999)}`;
      let estimatedCount = 450_000;
      let shDegree: 0 | 1 | 2 | 3 = 0;
      let fileToLoad = file;

      if (ext === 'ply') {
        try {
          const prepared = await preparePlyUpload(file, (text) => setStatusBanner({ kind: 'info', text }));
          if ('error' in prepared) {
            setStatusBanner({ kind: 'error', text: `"${file.name}": ${prepared.error}` });
            continue;
          }
          fileToLoad = prepared.fileToLoad;
          ext = prepared.ext;
          estimatedCount = prepared.vertexCount;
          shDegree = prepared.shDegree;
          if (prepared.summary) {
            plyHeaderInfoRef.current.set(id, prepared.summary);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setStatusBanner({ kind: 'error', text: `Fehler beim Vorbereiten von "${file.name}": ${msg}` });
          continue;
        }
      }

      const url = URL.createObjectURL(fileToLoad);
      const logicalPath = `splats/${id}/${file.name}`;
      registerAsset(logicalPath, { logicalPath, name: file.name, url, file: fileToLoad });
      autoFrameIdsRef.current.add(id);
      setStatusBanner({
        kind: 'info',
        text: `Lade "${file.name}" (${(fileToLoad.size / (1024 * 1024)).toFixed(1)} MB)…`,
      });
      commitProject((d) => {
        d.manifest.assets.splats[id] = {
          id,
          name: file.name,
          format: ext,
          alignmentMatrix4x4: [...IDENTITY_MAT4],
          lods: {
            lite: {
              src: logicalPath,
              splatCount: estimatedCount,
              shDegree,
              byteLength: fileToLoad.size,
            },
          },
          variants: ['default'],
          minimapWorldRect: { minX: -6, minZ: -6, maxX: 6, maxZ: 6 },
          heightSliceY: 2.3,
        };
      });
      addedIds.push(id);
    }
    if (addedIds.length > 0) {
      setSelectedSplatId(addedIds[0]);
      setVisibleSplatIds((prev) => Array.from(new Set([...prev, ...addedIds])));
    }
  };

  const handleReplaceSplat = async (file: File | undefined) => {
    if (!file || !activeSplat) return;
    let ext = (file.name.split('.').pop()?.toLowerCase() as typeof activeSplat.format) || activeSplat.format;
    let fileToLoad = file;
    let splatCount = activeSplat.lods.lite.splatCount;
    let shDegree = activeSplat.lods.lite.shDegree;

    if (ext === 'ply') {
      try {
        const prepared = await preparePlyUpload(file, (text) => setStatusBanner({ kind: 'info', text }));
        if ('error' in prepared) {
          setStatusBanner({ kind: 'error', text: `"${file.name}": ${prepared.error}` });
          return;
        }
        fileToLoad = prepared.fileToLoad;
        ext = prepared.ext;
        splatCount = prepared.vertexCount;
        shDegree = prepared.shDegree;
        if (prepared.summary) {
          plyHeaderInfoRef.current.set(activeSplat.id, prepared.summary);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatusBanner({ kind: 'error', text: `Fehler beim Vorbereiten von "${file.name}": ${msg}` });
        return;
      }
    }

    const url = URL.createObjectURL(fileToLoad);
    const logicalPath = `splats/${activeSplat.id}/${file.name}`;
    registerAsset(logicalPath, { logicalPath, name: file.name, url, file: fileToLoad });
    loadedSplatsRef.current.delete(activeSplat.id);
    loadingSplatsRef.current.delete(activeSplat.id);
    autoFrameIdsRef.current.add(activeSplat.id);
    setStatusBanner({
      kind: 'info',
      text: `Lade Ersatz-Scan "${file.name}" (${(fileToLoad.size / (1024 * 1024)).toFixed(1)} MB)…`,
    });
    commitProject((d) => {
      const target = d.manifest.assets.splats[activeSplat.id];
      if (!target) return;
      target.name = file.name;
      target.format = ext;
      target.lods.lite.src = logicalPath;
      target.lods.lite.byteLength = fileToLoad.size;
      target.lods.lite.splatCount = splatCount;
      target.lods.lite.shDegree = shDegree;
    });
  };

  const handleUploadFloorplan = async (file: File | undefined) => {
    if (!file || !activeSplat) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const url = URL.createObjectURL(file);
    const logicalPath = `overlays/floorplan_${activeSplat.id}_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    registerAsset(logicalPath, { logicalPath, name: file.name, url, bytes, file });
    commitProject((d) => {
      const s = d.manifest.assets.splats[activeSplat.id];
      if (s) {
        s.floorplanImage = logicalPath;
        s.minimapImage = logicalPath;
      }
    });
    setViewMode('topdown');
    setStatusBanner({ kind: 'success', text: `Grundriss "${file.name}" gespeichert (auch für Player-Minimap aktiv).` });
  };

  const handleDeleteSplat = (splatId: string) => {
    loadedSplatsRef.current.delete(splatId);
    loadingSplatsRef.current.delete(splatId);
    autoFrameIdsRef.current.delete(splatId);
    adapterRef.current?.unloadSplat(splatId);
    commitProject((d) => {
      delete d.manifest.assets.splats[splatId];
      d.manifest.timeline.visualTrack = d.manifest.timeline.visualTrack.filter(
        (c) => !(c.kind === '3dgs' && c.assetId === splatId),
      );
      d.manifest.spatialInteraction.walkableAreas = d.manifest.spatialInteraction.walkableAreas.filter(
        (w) => w.splatId !== splatId,
      );
    });
    setStatusBanner({ kind: 'info', text: 'Splat und zugehörige Timeline-/Zonen-Referenzen entfernt.' });
  };

  const handleAddSplatToTimeline = (splatId: string) => {
    commitProject((d) => {
      const startUs = d.manifest.timeline.visualTrack.reduce((mx, c) => Math.max(mx, c.endUs), 0);
      const durUs = secToUs(12);
      const segId = `seg_${Date.now()}`;
      d.manifest.timeline.visualTrack.push({
        id: segId,
        kind: '3dgs',
        assetId: splatId,
        variant: 'default',
        startUs,
        endUs: startUs + durUs,
        colorMatch: { ...DEFAULT_COLOR_MATCH },
        cameraPath: {
          positionInterpolation: 'catmull-rom-centripetal',
          rotationInterpolation: 'squad',
          constantSpeed: true,
          keyframes: [
            { id: `kf_${Date.now()}_0`, tRelUs: 0, pos: [0, 1.6, 3.5], rotQuat: eulerDegToQuat(0, 0, 0), fovVerticalDeg: 45, sensorWidthMm: 36, focalMm: 24 },
            { id: `kf_${Date.now()}_1`, tRelUs: secToUs(8), pos: [1.5, 1.6, 1.0], rotQuat: eulerDegToQuat(-25, 0, 0), fovVerticalDeg: 45, sensorWidthMm: 36, focalMm: 24 },
          ],
        },
      });
      d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, startUs + durUs);
      setSelectedClipId(segId);
    });
    setStatusBanner({ kind: 'success', text: 'Splat-Segment ans Ende der Timeline hinzugefügt.' });
  };

  const ensureWalkableArea = (d: typeof project, splatId: string): WalkableArea => {
    let wa = d.manifest.spatialInteraction.walkableAreas.find((w) => w.splatId === splatId);
    if (!wa) {
      wa = {
        id: `wa_${Date.now()}`,
        splatId,
        defaultEyeHeightM: 1.6,
        minHeightM: 1.0,
        maxHeightM: 2.3,
        pitchLimitDeg: [-55, 50],
        outerPolygonXZ: [],
        holesXZ: [],
      };
      d.manifest.spatialInteraction.walkableAreas.push(wa);
    }
    return wa;
  };

  const syncMinimapRect = (d: typeof project, splatId: string, poly: Vec2[]) => {
    const rect = computeMinimapRectFromPolygon(poly);
    const s = d.manifest.assets.splats[splatId];
    if (rect && s) s.minimapWorldRect = rect;
  };

  const applyTrsValues = (
    next: { x: number; y: number; z: number; yaw: number; pitch: number; roll: number; scale: number },
    silent = false,
  ) => {
    if (!activeSplat) return;
    const mat = mat4FromTRS(
      [next.x, next.y, next.z],
      eulerDegToQuat(next.yaw, next.pitch, next.roll),
      Math.max(0.05, next.scale),
    );
    const updater = (d: typeof project) => {
      const s = d.manifest.assets.splats[activeSplat.id];
      if (s) s.alignmentMatrix4x4 = mat;
    };
    if (silent) updateProjectSilent(updater);
    else commitProject(updater);
  };

  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!viewportRef.current) return;
    const isNavButton = e.button === 1 || e.button === 2 || (e.button === 0 && toolMode === 'navigate' && workflow.kind === 'none');
    if (isNavButton) {
      const mode =
        viewMode === 'topdown'
          ? 'pan2d'
          : e.button === 2 || e.shiftKey
            ? 'pan3d'
            : 'look';
      navDragRef.current = {
        active: true,
        moved: false,
        mode,
        lastX: e.clientX,
        lastY: e.clientY,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (polyDragRef.current && activeSplat && viewMode === 'topdown') {
      const pt = screenToWorldXZ(e.clientX, e.clientY);
      const drag = polyDragRef.current;
      updateProjectSilent((d) => {
        const wa = d.manifest.spatialInteraction.walkableAreas.find((w) => w.splatId === activeSplat.id);
        if (!wa) return;
        if (drag.kind === 'outer' && wa.outerPolygonXZ[drag.ptIdx]) {
          wa.outerPolygonXZ[drag.ptIdx] = pt;
          syncMinimapRect(d, activeSplat.id, wa.outerPolygonXZ);
        } else if (drag.kind === 'hole' && drag.holeIdx !== undefined && wa.holesXZ?.[drag.holeIdx]?.[drag.ptIdx]) {
          wa.holesXZ[drag.holeIdx][drag.ptIdx] = pt;
        }
      });
      return;
    }

    const nav = navDragRef.current;
    if (!nav?.active) return;
    const dx = e.clientX - nav.lastX;
    const dy = e.clientY - nav.lastY;
    if (Math.hypot(dx, dy) > 2) nav.moved = true;
    nav.lastX = e.clientX;
    nav.lastY = e.clientY;

    if (nav.mode === 'pan2d') {
      const worldPerPx = (2 * halfExtent) / Math.max(1, viewportSize.h);
      setPanXZ(([px, pz]) => [px - dx * worldPerPx, pz - dy * worldPerPx]);
    } else if (nav.mode === 'look') {
      setCam3D((prev) => ({
        ...prev,
        yaw: prev.yaw - dx * 0.25,
        pitch: Math.max(-85, Math.min(85, prev.pitch - dy * 0.22)),
      }));
    } else if (nav.mode === 'pan3d') {
      const q = eulerDegToQuat(cam3D.yaw, cam3D.pitch, 0);
      const right = rotateVec3ByQuat([1, 0, 0], q);
      const up = rotateVec3ByQuat([0, 1, 0], q);
      const s = 0.01;
      setCam3D((prev) => ({
        ...prev,
        pos: [
          prev.pos[0] - right[0] * dx * s + up[0] * dy * s,
          prev.pos[1] - right[1] * dx * s + up[1] * dy * s,
          prev.pos[2] - right[2] * dx * s + up[2] * dy * s,
        ],
      }));
    }
  };

  const handleViewportPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (polyDragRef.current) {
      if (viewportRef.current?.hasPointerCapture(polyDragRef.current.pointerId)) {
        viewportRef.current.releasePointerCapture(polyDragRef.current.pointerId);
      }
      polyDragRef.current = null;
      return;
    }
    const nav = navDragRef.current;
    navDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (nav?.moved) return;
    if (e.button !== 0) return;

    if (!activeSplat || !adapterRef.current || !viewportRef.current) return;
    const rect = viewportRef.current.getBoundingClientRect();
    const u = (e.clientX - rect.left) / Math.max(1, rect.width);
    const v = (e.clientY - rect.top) / Math.max(1, rect.height);
    const ndcX = u * 2 - 1;
    const ndcY = -(v * 2 - 1);

    if (workflow.kind === 'floor') {
      const hit = adapterRef.current.raycastSplat(activeSplat.id, ndcX, ndcY) ?? adapterRef.current.raycastScreen(ndcX, ndcY);
      if (!hit) {
        setStatusBanner({ kind: 'info', text: 'Kein Splat-Punkt getroffen – bitte näher auf den Boden klicken.' });
        return;
      }
      const nextPts = [...workflow.pts, hit];
      if (nextPts.length >= 3) {
        const deltaMat = computeFloorAlignmentMatrix([nextPts[0], nextPts[1], nextPts[2]]);
        const newMat = mat4Multiply(deltaMat, activeSplat.alignmentMatrix4x4);
        commitProject((d) => {
          d.manifest.assets.splats[activeSplat.id].alignmentMatrix4x4 = newMat;
        });
        setWorkflow({ kind: 'none' });
        setStatusBanner({ kind: 'success', text: 'Bodenebene auf Y = 0 ausgerichtet!' });
      } else {
        setWorkflow({ kind: 'floor', pts: nextPts });
      }
      return;
    }

    if (workflow.kind === 'scale') {
      const hit = adapterRef.current.raycastSplat(activeSplat.id, ndcX, ndcY) ?? adapterRef.current.raycastScreen(ndcX, ndcY);
      if (!hit) {
        setStatusBanner({ kind: 'info', text: 'Kein Splat-Punkt getroffen – bitte auf eine Kante/Türrahmen klicken.' });
        return;
      }
      const nextPts = [...workflow.pts, hit];
      if (nextPts.length >= 2) {
        const newMat = computeScaleAdjustedMatrix(activeSplat.alignmentMatrix4x4, nextPts[0], nextPts[1], scaleDistanceM);
        commitProject((d) => {
          d.manifest.assets.splats[activeSplat.id].alignmentMatrix4x4 = newMat;
        });
        setWorkflow({ kind: 'none' });
        setStatusBanner({ kind: 'success', text: `Maßstab auf ${scaleDistanceM.toFixed(2)} m kalibriert!` });
      } else {
        setWorkflow({ kind: 'scale', pts: nextPts });
      }
      return;
    }

    if (workflow.kind === 'north') {
      const hit =
        adapterRef.current.raycastSplat(activeSplat.id, ndcX, ndcY) ??
        adapterRef.current.raycastGroundFallback(ndcX, ndcY, 0);
      if (!hit) {
        setStatusBanner({ kind: 'info', text: 'Kein Punkt getroffen – bitte zwei Punkte entlang der Hauptachse/Wand anklicken.' });
        return;
      }
      const nextPts = [...workflow.pts, hit];
      if (nextPts.length >= 2) {
        const newMat = computeNorthAlignmentMatrix(activeSplat.alignmentMatrix4x4, nextPts[0], nextPts[1]);
        commitProject((d) => {
          d.manifest.assets.splats[activeSplat.id].alignmentMatrix4x4 = newMat;
        });
        setWorkflow({ kind: 'none' });
        setStatusBanner({ kind: 'success', text: 'Hauptachse / Norden (-Z) ausgerichtet!' });
      } else {
        setWorkflow({ kind: 'north', pts: nextPts });
      }
      return;
    }

    if (workflow.kind === 'align-src') {
      const hit = adapterRef.current.raycastSplat(activeSplat.id, ndcX, ndcY) ?? adapterRef.current.raycastScreen(ndcX, ndcY);
      if (!hit) {
        setStatusBanner({ kind: 'info', text: `Kein Punkt auf aktivem Splat "${activeSplat.name ?? activeSplat.id}" getroffen.` });
        return;
      }
      const nextSrc = [...workflow.srcPts, hit];
      if (nextSrc.length >= 3) {
        setWorkflow({ kind: 'align-tgt', targetId: workflow.targetId, srcPts: nextSrc, tgtPts: [] });
        setStatusBanner({ kind: 'info', text: 'Jetzt 3 korrespondierende Punkte auf dem Referenz-Splat anklicken.' });
      } else {
        setWorkflow({ ...workflow, srcPts: nextSrc });
      }
      return;
    }

    if (workflow.kind === 'align-tgt') {
      const hit = adapterRef.current.raycastSplat(workflow.targetId, ndcX, ndcY) ?? adapterRef.current.raycastScreen(ndcX, ndcY);
      if (!hit) {
        setStatusBanner({ kind: 'info', text: 'Kein Punkt auf dem Referenz-Splat getroffen.' });
        return;
      }
      const nextTgt = [...workflow.tgtPts, hit];
      if (nextTgt.length >= 3) {
        try {
          const deltaMat: Mat4Tuple = computePointPairAlignmentMatrix(
            [workflow.srcPts[0], workflow.srcPts[1], workflow.srcPts[2]],
            [nextTgt[0], nextTgt[1], nextTgt[2]],
            estimateScaleInAlign,
          );
          const combined = mat4Multiply(deltaMat, activeSplat.alignmentMatrix4x4);
          commitProject((d) => {
            d.manifest.assets.splats[activeSplat.id].alignmentMatrix4x4 = combined;
          });
          setStatusBanner({ kind: 'success', text: 'Multi-Splat-Abgleich angewendet – beide Splats liegen jetzt übereinander!' });
        } catch (err) {
          setStatusBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
        }
        setWorkflow({ kind: 'none' });
      } else {
        setWorkflow({ ...workflow, tgtPts: nextTgt });
      }
      return;
    }

    // Polygon drawing (Begehbar / Sperrzone)
    if (toolMode === 'poly' || toolMode === 'hole') {
      let pt: Vec2;
      if (viewMode === 'topdown') {
        pt = screenToWorldXZ(e.clientX, e.clientY);
      } else {
        const hit = adapterRef.current.raycastGroundFallback(ndcX, ndcY, 0);
        if (!hit) {
          setStatusBanner({ kind: 'info', text: 'Kein Bodenpunkt getroffen – zum genauen Einzeichnen am besten auf „Top-Down“ wechseln.' });
          return;
        }
        pt = [Number(hit[0].toFixed(2)), Number(hit[2].toFixed(2))];
      }
      commitProject((d) => {
        const wa = ensureWalkableArea(d, activeSplat.id);
        if (toolMode === 'poly') {
          wa.outerPolygonXZ.push(pt);
          syncMinimapRect(d, activeSplat.id, wa.outerPolygonXZ);
        } else {
          wa.holesXZ = wa.holesXZ ?? [];
          while (wa.holesXZ.length <= activeHoleIdx) wa.holesXZ.push([]);
          wa.holesXZ[activeHoleIdx].push(pt);
        }
      });
    }
  };

  const handleViewportWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (viewMode === 'topdown') {
      setHalfExtent((h) => Math.max(1.5, Math.min(25, Number((h * Math.exp(e.deltaY * 0.0012)).toFixed(2)))));
    } else {
      const q = eulerDegToQuat(cam3D.yaw, cam3D.pitch, 0);
      const fwd = rotateVec3ByQuat([0, 0, -1], q);
      const move = -Math.sign(e.deltaY) * 0.45;
      setCam3D((prev) => ({
        ...prev,
        pos: [
          prev.pos[0] + fwd[0] * move,
          prev.pos[1] + fwd[1] * move,
          prev.pos[2] + fwd[2] * move,
        ],
      }));
    }
  };

  const startMultiSplatAlign = () => {
    if (!activeSplat || !referenceSplatId || referenceSplatId === activeSplat.id) return;
    setVisibleSplatIds((prev) => Array.from(new Set([...prev, activeSplat.id, referenceSplatId])));
    setWorkflow({ kind: 'align-src', targetId: referenceSplatId, srcPts: [], tgtPts: [] });
    setViewMode('3d');
    setStatusBanner({
      kind: 'info',
      text: `Multi-Splat-Abgleich: Klicke 3 markante Punkte auf "${activeSplat.name ?? activeSplat.id}".`,
    });
  };

  const toggleVisibleSplat = (id: string) => {
    setVisibleSplatIds((prev) =>
      prev.includes(id) ? (prev.length > 1 ? prev.filter((x) => x !== id) : prev) : [...prev, id],
    );
  };

  const instructionText =
    workflow.kind === 'floor'
      ? `3-Punkt-Bodenebene: Punkt ${workflow.pts.length + 1}/3 auf dem Boden anklicken`
      : workflow.kind === 'scale'
        ? `2-Punkt-Maßstab (${scaleDistanceM.toFixed(2)} m): Punkt ${workflow.pts.length + 1}/2 anklicken`
        : workflow.kind === 'north'
          ? `2-Punkt Hauptachse (-Z / Norden): Punkt ${workflow.pts.length + 1}/2 entlang der Raumachse anklicken`
          : workflow.kind === 'align-src'
            ? `Multi-Splat (1/2): Punkt ${workflow.srcPts.length + 1}/3 auf aktivem Splat anklicken`
            : workflow.kind === 'align-tgt'
              ? `Multi-Splat (2/2): Korrespondierenden Punkt ${workflow.tgtPts.length + 1}/3 auf Referenz-Splat anklicken`
              : toolMode === 'poly'
                ? 'Begehbaren Bereich (Grün) einzeichnen: Ecken anklicken (in Top-Down ziehbar, Rechtsklick löscht)'
                : toolMode === 'hole'
                  ? `Sperrzone ${activeHoleIdx + 1} (Rot) einzeichnen: Hindernis-Ecken anklicken`
                  : viewMode === '3d'
                    ? '3D-Steuerung: Links-Ziehen = Umschauen · Rechts-/Shift-Ziehen = Pan · Mausrad/WASD/Q/E = Fliegen'
                    : 'Top-Down-Steuerung: Links-Ziehen = Verschieben · Mausrad = Zoom · Polygon-Punkte direkt ziehen';

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: '255px minmax(0, 1fr) 345px',
        height: '100%',
        minHeight: 0,
        overflow: 'hidden',
        background: '#070a10',
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        void handleImportSplats(e.dataTransfer.files);
      }}
    >
      {/* 1. LEFT SIDEBAR: Splat Manager & Import */}
      <aside style={{ borderRight: '1px solid #1e293b', background: '#0b101b', padding: 10, display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 11.5, fontWeight: 700, color: '#cbd5e1', letterSpacing: '0.03em' }}>
            SPLATS VERWALTEN ({splats.length})
          </span>
          <button onClick={() => importInputRef.current?.click()} style={btnStyle(true)}>
            + Import
          </button>
          <input
            ref={importInputRef}
            type="file"
            multiple
            accept=".spz,.ply,.splat,.ksplat,.sog,.rad"
            style={{ display: 'none' }}
            onChange={(e) => {
              void handleImportSplats(e.target.files);
              e.currentTarget.value = '';
            }}
          />
        </div>

        <div style={{ fontSize: 11, color: '#64748b', border: '1px dashed #243047', borderRadius: 7, padding: 8, textAlign: 'center' }}>
          .spz, .ply, .splat, .sog oder .rad hierher ziehen
        </div>

        {splats.length === 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 8, background: '#131b2e', borderRadius: 8, fontSize: 11.5, color: '#94a3b8' }}>
            <span>Noch keine 3DGS-Szene geladen.</span>
            <button onClick={() => void loadDemoProject()} style={btnStyle(true)}>
              ✦ Demo-Projekt laden
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {splats.map((s) => {
              const isSelected = activeSplat?.id === s.id;
              const isVisible = visibleSplatIds.includes(s.id);
              const isOffline = !hasAsset(s.lods.lite.src);
              return (
                <div
                  key={s.id}
                  onClick={() => {
                    setSelectedSplatId(s.id);
                    if (!visibleSplatIds.includes(s.id)) {
                      setVisibleSplatIds((prev) => [...prev, s.id]);
                    }
                  }}
                  style={{
                    background: isSelected ? '#17233b' : '#111827',
                    border: `1px solid ${isSelected ? '#ff6b00' : '#1e293b'}`,
                    borderRadius: 8,
                    padding: 8,
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, color: '#f8fafc', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {s.name ?? s.id}
                    </span>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleVisibleSplat(s.id);
                      }}
                      title="Sichtbarkeit umschalten (für Multi-Splat-Overlay)"
                      style={{
                        background: isVisible ? '#14532d' : '#1e293b',
                        color: isVisible ? '#4ade80' : '#64748b',
                        border: '1px solid #334155',
                        borderRadius: 5,
                        padding: '2px 6px',
                        fontSize: 11,
                        cursor: 'pointer',
                      }}
                    >
                      {isVisible ? '👁 An' : 'Aus'}
                    </button>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 10.5, color: '#94a3b8' }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <span>{s.format.toUpperCase()} · ~{Math.round(s.lods.lite.splatCount / 1000)}k</span>
                      {isOffline && (
                        <span style={{ color: '#fbbf24', fontWeight: 700 }} title="Nach Browser-Reload bitte über ↻ neu verknüpfen">
                          ⚠ Offline
                        </span>
                      )}
                    </span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedSplatId(s.id);
                          replaceInputRef.current?.click();
                        }}
                        style={isOffline ? { ...miniBtn, background: '#b45309', borderColor: '#f59e0b', color: '#fff' } : miniBtn}
                        title={isOffline ? 'Lokale Datei nach Reload neu verknüpfen' : 'Scan-Datei ersetzen (Ausrichtung bleibt)'}
                      >
                        ↻
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleAddSplatToTimeline(s.id);
                        }}
                        style={miniBtn}
                        title="Als 3DGS-Segment auf Timeline einfügen"
                      >
                        +TL
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteSplat(s.id);
                        }}
                        style={miniBtn}
                        title="Splat entfernen"
                      >
                        🗑
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <input
          ref={replaceInputRef}
          type="file"
          accept=".spz,.ply,.splat,.ksplat,.sog,.rad"
          style={{ display: 'none' }}
          onChange={(e) => {
            void handleReplaceSplat(e.target.files?.[0]);
            e.currentTarget.value = '';
          }}
        />

        <div style={{ marginTop: 'auto', borderTop: '1px solid #1e293b', paddingTop: 8, fontSize: 11, color: '#94a3b8', display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div style={{ fontWeight: 700, color: '#cbd5e1' }}>GRUNDRISS-BILD (MINIMAP)</div>
          <button onClick={() => floorplanInputRef.current?.click()} style={btnStyle(false)} disabled={!activeSplat}>
            🗺 Grundriss-Overlay laden
          </button>
          <input
            ref={floorplanInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={(e) => {
              void handleUploadFloorplan(e.target.files?.[0]);
              e.currentTarget.value = '';
            }}
          />
          {floorplanUrl && (
            <label style={{ fontSize: 10.5 }}>
              Deckkraft ({Math.round(floorplanOpacity * 100)}%)
              <input
                type="range"
                min={0.1}
                max={1}
                step={0.05}
                value={floorplanOpacity}
                onChange={(e) => setFloorplanOpacity(Number(e.target.value))}
                style={{ width: '100%' }}
              />
            </label>
          )}
        </div>
      </aside>

      {/* 2. CENTER VIEWPORT: 3D & Top-Down + Interactive Zones */}
      <section style={{ display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 10px', borderBottom: '1px solid #1e293b', background: '#0b101b', gap: 8, flexWrap: 'wrap', flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button onClick={() => setViewMode('3d')} style={btnStyle(viewMode === '3d')}>🎥 3D-Ansicht</button>
            <button onClick={() => setViewMode('topdown')} style={btnStyle(viewMode === 'topdown')}>🗺 Top-Down</button>
            <span style={{ width: 1, height: 18, background: '#1e293b', margin: '0 4px' }} />
            <button onClick={() => { setToolMode('navigate'); setWorkflow({ kind: 'none' }); }} style={btnStyle(toolMode === 'navigate' && workflow.kind === 'none')}>
              🖐 Navigieren
            </button>
            <button onClick={() => { setToolMode('poly'); setSceneFocusTab('zones'); setWorkflow({ kind: 'none' }); }} style={btnStyle(toolMode === 'poly')}>
              ✅ Begehbar
            </button>
            <button onClick={() => { setToolMode('hole'); setSceneFocusTab('zones'); setWorkflow({ kind: 'none' }); }} style={btnStyle(toolMode === 'hole')}>
              🚫 Sperrzone
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
            {viewMode === 'topdown' && (
              <label style={{ color: '#cbd5e1', display: 'flex', alignItems: 'center', gap: 4 }}>
                Decke {sliceY.toFixed(1)}m
                <input
                  type="range"
                  min={0.5}
                  max={5.0}
                  step={0.1}
                  value={sliceY}
                  onChange={(e) => setSliceY(Number(e.target.value))}
                  style={{ width: 70 }}
                />
              </label>
            )}
            <button
              onClick={() => {
                if (!activeSplat || !frameSplatInView(activeSplat.id)) {
                  setCam3D({ pos: [1.4, 2.0, 3.2], yaw: 18, pitch: -14 });
                  setPanXZ([0, -2]);
                  setHalfExtent(6.5);
                }
              }}
              style={miniBtn}
              title="Kamera auf aktiven Splat zentrieren"
            >
              🎯 Zentrieren
            </button>
            <button onClick={() => setShowHelpers((h) => !h)} style={btnStyle(showHelpers)}>Raster Y=0</button>
            <button onClick={() => setHeatmap((h) => !h)} style={btnStyle(heatmap)}>Heatmap</button>
          </div>
        </div>

        <div
          ref={viewportRef}
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={handleViewportPointerUp}
          onWheel={handleViewportWheel}
          onContextMenu={(e) => e.preventDefault()}
          style={{
            position: 'relative',
            flex: 1,
            minHeight: 0,
            overflow: 'hidden',
            cursor: workflow.kind !== 'none' || toolMode !== 'navigate' ? 'crosshair' : 'grab',
          }}
        >
          <canvas
            ref={canvas3DRef}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }}
          />

          {viewMode === 'topdown' && (
            <>
              {floorplanUrl && (
                <img
                  src={floorplanUrl}
                  alt="Grundriss"
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: '100%',
                    height: '100%',
                    objectFit: 'contain',
                    opacity: floorplanOpacity,
                    pointerEvents: 'none',
                  }}
                />
              )}
              <svg
                viewBox={`0 0 ${viewportSize.w} ${viewportSize.h}`}
                style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}
              >
                {walkable && walkable.outerPolygonXZ.length >= 2 && (
                  <polygon
                    points={walkable.outerPolygonXZ.map(([x, z]) => worldToScreen(x, z).join(',')).join(' ')}
                    fill="rgba(34, 197, 94, 0.16)"
                    stroke="#22c55e"
                    strokeWidth={2}
                  />
                )}
                {walkable?.outerPolygonXZ.map(([x, z], idx) => {
                  const [sx, sy] = worldToScreen(x, z);
                  return (
                    <circle
                      key={`out_${idx}`}
                      cx={sx}
                      cy={sy}
                      r={6.5}
                      fill="#22c55e"
                      stroke="#ffffff"
                      strokeWidth={1.5}
                      style={{ pointerEvents: 'auto', cursor: 'move' }}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        if (e.button === 2 && activeSplat) {
                          commitProject((d) => {
                            const wa = d.manifest.spatialInteraction.walkableAreas.find((w) => w.splatId === activeSplat.id);
                            if (wa) {
                              wa.outerPolygonXZ.splice(idx, 1);
                              syncMinimapRect(d, activeSplat.id, wa.outerPolygonXZ);
                            }
                          });
                          return;
                        }
                        pushUndoSnapshot();
                        polyDragRef.current = { kind: 'outer', ptIdx: idx, pointerId: e.pointerId };
                        viewportRef.current?.setPointerCapture(e.pointerId);
                      }}
                    />
                  );
                })}

                {(walkable?.holesXZ ?? []).map((hole, hIdx) => (
                  <g key={`hole_${hIdx}`}>
                    {hole.length >= 2 && (
                      <polygon
                        points={hole.map(([x, z]) => worldToScreen(x, z).join(',')).join(' ')}
                        fill="rgba(239, 68, 68, 0.28)"
                        stroke={hIdx === activeHoleIdx ? '#f97316' : '#ef4444'}
                        strokeWidth={2}
                      />
                    )}
                    {hole.map(([x, z], pIdx) => {
                      const [sx, sy] = worldToScreen(x, z);
                      return (
                        <circle
                          key={`h_${hIdx}_${pIdx}`}
                          cx={sx}
                          cy={sy}
                          r={6}
                          fill="#ef4444"
                          stroke="#ffffff"
                          strokeWidth={1.5}
                          style={{ pointerEvents: 'auto', cursor: 'move' }}
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            if (e.button === 2 && activeSplat) {
                              commitProject((d) => {
                                const wa = d.manifest.spatialInteraction.walkableAreas.find((w) => w.splatId === activeSplat.id);
                                wa?.holesXZ?.[hIdx]?.splice(pIdx, 1);
                              });
                              return;
                            }
                            pushUndoSnapshot();
                            polyDragRef.current = { kind: 'hole', holeIdx: hIdx, ptIdx: pIdx, pointerId: e.pointerId };
                            viewportRef.current?.setPointerCapture(e.pointerId);
                          }}
                        />
                      );
                    })}
                  </g>
                ))}
              </svg>
            </>
          )}

          <div style={{ position: 'absolute', top: 10, left: 10, display: 'flex', flexDirection: 'column', gap: 6, pointerEvents: 'none' }}>
            <div style={{ background: 'rgba(11,16,27,0.88)', border: '1px solid #243047', borderRadius: 7, padding: '6px 10px', fontSize: 11.5, color: '#e2e8f0' }}>
              {instructionText}
            </div>
            {statusBanner && (
              <div
                style={{
                  background:
                    statusBanner.kind === 'error'
                      ? 'rgba(127, 29, 29, 0.94)'
                      : statusBanner.kind === 'info'
                        ? 'rgba(30, 41, 59, 0.94)'
                        : 'rgba(20, 83, 45, 0.92)',
                  border: `1px solid ${
                    statusBanner.kind === 'error'
                      ? '#ef4444'
                      : statusBanner.kind === 'info'
                        ? '#38bdf8'
                        : '#22c55e'
                  }`,
                  borderRadius: 7,
                  padding: '5px 10px',
                  fontSize: 11.5,
                  color: statusBanner.kind === 'error' ? '#fecaca' : '#ecfdf5',
                  pointerEvents: 'auto',
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <span>{statusBanner.text}</span>
                <button onClick={() => setStatusBanner(null)} style={{ background: 'transparent', border: 'none', color: '#fff', cursor: 'pointer' }}>✕</button>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 3. RIGHT INSPECTOR: Alignment / Multi-Splat & Walkable Zones */}
      <aside style={{ borderLeft: '1px solid #1e293b', background: '#0b101b', display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }}>
        <div style={{ display: 'flex', borderBottom: '1px solid #1e293b', flexShrink: 0 }}>
          <button onClick={() => setSceneFocusTab('align')} style={tabBtnStyle(sceneFocusTab === 'align')}>
            Ausrichtung & Multi-Splat
          </button>
          <button onClick={() => setSceneFocusTab('zones')} style={tabBtnStyle(sceneFocusTab === 'zones')}>
            Begehbare Zonen
          </button>
        </div>

        {!activeSplat ? (
          <div style={{ padding: 14, fontSize: 12, color: '#64748b' }}>
            Importiere links einen Splat, um Ausrichtung und Bewegungszonen einzurichten.
          </div>
        ) : sceneFocusTab === 'align' ? (
          <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
            <div style={{ fontSize: 11.5, color: '#94a3b8' }}>
              Aktiver Splat: <strong style={{ color: '#f8fafc' }}>{activeSplat.name ?? activeSplat.id}</strong>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
              {(
                [
                  ['X (m)', activeTrs.pos[0], 0.05, (v: number) => applyTrsValues({ x: v, y: activeTrs.pos[1], z: activeTrs.pos[2], yaw: activeTrs.yaw, pitch: activeTrs.pitch, roll: activeTrs.roll, scale: activeTrs.scale })],
                  ['Y (m)', activeTrs.pos[1], 0.05, (v: number) => applyTrsValues({ x: activeTrs.pos[0], y: v, z: activeTrs.pos[2], yaw: activeTrs.yaw, pitch: activeTrs.pitch, roll: activeTrs.roll, scale: activeTrs.scale })],
                  ['Z (m)', activeTrs.pos[2], 0.05, (v: number) => applyTrsValues({ x: activeTrs.pos[0], y: activeTrs.pos[1], z: v, yaw: activeTrs.yaw, pitch: activeTrs.pitch, roll: activeTrs.roll, scale: activeTrs.scale })],
                  ['Yaw °', activeTrs.yaw, 1, (v: number) => applyTrsValues({ x: activeTrs.pos[0], y: activeTrs.pos[1], z: activeTrs.pos[2], yaw: v, pitch: activeTrs.pitch, roll: activeTrs.roll, scale: activeTrs.scale })],
                  ['Pitch °', activeTrs.pitch, 1, (v: number) => applyTrsValues({ x: activeTrs.pos[0], y: activeTrs.pos[1], z: activeTrs.pos[2], yaw: activeTrs.yaw, pitch: v, roll: activeTrs.roll, scale: activeTrs.scale })],
                  ['Roll °', activeTrs.roll, 1, (v: number) => applyTrsValues({ x: activeTrs.pos[0], y: activeTrs.pos[1], z: activeTrs.pos[2], yaw: activeTrs.yaw, pitch: activeTrs.pitch, roll: v, scale: activeTrs.scale })],
                ] as const
              ).map(([label, val, step, onChange]) => (
                <label key={label} style={{ fontSize: 10.5, color: '#94a3b8' }}>
                  {label}
                  <input
                    type="number"
                    step={step}
                    value={Number(val.toFixed(2))}
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      if (Number.isFinite(n)) onChange(n);
                    }}
                    style={numInput}
                  />
                </label>
              ))}
            </div>

            <label style={{ fontSize: 11, color: '#cbd5e1' }}>
              Maßstab (Scale): {activeTrs.scale.toFixed(2)}×
              <input
                type="range"
                min={0.1}
                max={4.0}
                step={0.02}
                value={activeTrs.scale}
                onPointerDown={() => pushUndoSnapshot()}
                onChange={(e) =>
                  applyTrsValues(
                    {
                      x: activeTrs.pos[0],
                      y: activeTrs.pos[1],
                      z: activeTrs.pos[2],
                      yaw: activeTrs.yaw,
                      pitch: activeTrs.pitch,
                      roll: activeTrs.roll,
                      scale: Number(e.target.value),
                    },
                    true,
                  )
                }
                style={{ width: '100%' }}
              />
            </label>

            <div style={{ borderTop: '1px solid #1e293b', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={secHeader}>EINZEL-SPLAT KALIBRIERUNG</div>
              <button
                onClick={() => {
                  setViewMode('3d');
                  setWorkflow({ kind: 'floor', pts: [] });
                }}
                style={btnStyle(workflow.kind === 'floor')}
              >
                3-Punkt Bodenebene (Y = 0)
              </button>
              <button
                onClick={() => {
                  setWorkflow({ kind: 'north', pts: [] });
                }}
                style={btnStyle(workflow.kind === 'north')}
              >
                2-Punkt Hauptachse / Norden (-Z)
              </button>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  type="number"
                  step={0.1}
                  min={0.1}
                  value={scaleDistanceM}
                  onChange={(e) => setScaleDistanceM(Math.max(0.1, Number(e.target.value)))}
                  style={{ ...numInput, width: 76 }}
                  title="Bekannte Referenzlänge in Metern"
                />
                <button
                  onClick={() => {
                    setViewMode('3d');
                    setWorkflow({ kind: 'scale', pts: [] });
                  }}
                  style={{ ...btnStyle(workflow.kind === 'scale'), flex: 1 }}
                >
                  2-Punkt-Maßstab (m)
                </button>
              </div>
              <button
                onClick={() => {
                  commitProject((d) => {
                    d.manifest.assets.splats[activeSplat.id].alignmentMatrix4x4 = mat4Multiply(
                      [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1],
                      d.manifest.assets.splats[activeSplat.id].alignmentMatrix4x4,
                    );
                  });
                  setStatusBanner({ kind: 'success', text: 'Splat um 180° gedreht (COLMAP +Y-down ↔ +Y-up).' });
                }}
                style={btnStyle(false)}
              >
                ↕ 180° COLMAP-Flip (Kopfstand korrigieren)
              </button>
              <button
                onClick={() =>
                  commitProject((d) => {
                    d.manifest.assets.splats[activeSplat.id].alignmentMatrix4x4 = [...IDENTITY_MAT4];
                  })
                }
                style={btnStyle(false)}
              >
                Ausrichtung zurücksetzen
              </button>
              {workflow.kind !== 'none' && (
                <button onClick={() => setWorkflow({ kind: 'none' })} style={{ ...btnStyle(false), borderColor: '#dc2626', color: '#fca5a5' }}>
                  ✕ Kalibrierung abbrechen
                </button>
              )}
            </div>

            <div style={{ borderTop: '1px solid #1e293b', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 7 }}>
              <div style={secHeader}>MULTI-SPLAT ÜBEREINANDERLEGEN</div>
              {splats.length < 2 ? (
                <div style={{ fontSize: 11, color: '#64748b' }}>
                  Importiere links mindestens einen zweiten Splat, um zwei Scans exakt aufeinander auszurichten.
                </div>
              ) : (
                <>
                  <label style={{ fontSize: 11, color: '#94a3b8' }}>
                    Referenz-Splat (Ziel):
                    <select
                      value={referenceSplatId}
                      onChange={(e) => setReferenceSplatId(e.target.value)}
                      style={{ ...numInput, marginTop: 4 }}
                    >
                      {splats
                        .filter((s) => s.id !== activeSplat.id)
                        .map((s) => (
                          <option key={s.id} value={s.id}>{s.name ?? s.id}</option>
                        ))}
                    </select>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: '#cbd5e1' }}>
                    <input
                      type="checkbox"
                      checked={estimateScaleInAlign}
                      onChange={(e) => setEstimateScaleInAlign(e.target.checked)}
                    />
                    Maßstab automatisch mit angleichen
                  </label>
                  <button
                    onClick={startMultiSplatAlign}
                    style={btnStyle(workflow.kind === 'align-src' || workflow.kind === 'align-tgt')}
                  >
                    3-Punkt-Abgleich starten
                  </button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
            <div style={secHeader}>BEGEHBARER BEREICH (GRÜN)</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
              <button
                onClick={() => {
                  setViewMode('topdown');
                  setToolMode(toolMode === 'poly' ? 'navigate' : 'poly');
                }}
                style={btnStyle(toolMode === 'poly')}
              >
                {toolMode === 'poly' ? '✓ Zeichnen aktiv' : '+ Punkte setzen'}
              </button>
              <button
                onClick={() =>
                  commitProject((d) => {
                    const wa = ensureWalkableArea(d, activeSplat.id);
                    wa.outerPolygonXZ.pop();
                    syncMinimapRect(d, activeSplat.id, wa.outerPolygonXZ);
                  })
                }
                style={btnStyle(false)}
              >
                ↶ Letzten Punkt
              </button>
              <button
                onClick={() => {
                  setViewMode('topdown');
                  commitProject((d) => {
                    const wa = ensureWalkableArea(d, activeSplat.id);
                    wa.outerPolygonXZ = [[-4, -4], [4, -4], [4, 4], [-4, 4]];
                    syncMinimapRect(d, activeSplat.id, wa.outerPolygonXZ);
                  });
                }}
                style={btnStyle(false)}
              >
                Standard-Box (±4 m)
              </button>
              <button
                onClick={() =>
                  commitProject((d) => {
                    const wa = ensureWalkableArea(d, activeSplat.id);
                    wa.outerPolygonXZ = [];
                  })
                }
                style={btnStyle(false)}
              >
                Polygon leeren
              </button>
            </div>

            <div style={{ borderTop: '1px solid #1e293b', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={secHeader}>SPERRZONEN / HINDERNISSE (ROT)</div>
              <button
                onClick={() => {
                  setViewMode('topdown');
                  commitProject((d) => {
                    const wa = ensureWalkableArea(d, activeSplat.id);
                    wa.holesXZ = wa.holesXZ ?? [];
                    wa.holesXZ.push([]);
                    setActiveHoleIdx(wa.holesXZ.length - 1);
                  });
                  setToolMode('hole');
                }}
                style={btnStyle(toolMode === 'hole')}
              >
                + Neue Sperrzone zeichnen
              </button>

              {(walkable?.holesXZ ?? []).map((hole, idx) => (
                <div
                  key={idx}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    background: idx === activeHoleIdx ? '#17233b' : '#131b2e',
                    border: `1px solid ${idx === activeHoleIdx ? '#ef4444' : '#1e293b'}`,
                    borderRadius: 6,
                    padding: '5px 8px',
                    fontSize: 11.5,
                  }}
                >
                  <span
                    onClick={() => {
                      setActiveHoleIdx(idx);
                      setToolMode('hole');
                      setViewMode('topdown');
                    }}
                    style={{ cursor: 'pointer', flex: 1 }}
                  >
                    Sperrzone {idx + 1} ({hole.length} Punkte)
                  </span>
                  <button
                    onClick={() =>
                      commitProject((d) => {
                        const wa = ensureWalkableArea(d, activeSplat.id);
                        wa.holesXZ?.splice(idx, 1);
                      })
                    }
                    style={miniBtn}
                  >
                    🗑
                  </button>
                </div>
              ))}
            </div>

            {walkable && (
              <div style={{ borderTop: '1px solid #1e293b', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={secHeader}>HÖHEN- & BLICKGRENZEN</div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
                  <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
                    Augenhöhe
                    <input
                      type="number"
                      step={0.1}
                      value={walkable.defaultEyeHeightM}
                      onChange={(e) =>
                        commitProject((d) => {
                          ensureWalkableArea(d, activeSplat.id).defaultEyeHeightM = Number(e.target.value);
                        })
                      }
                      style={numInput}
                    />
                  </label>
                  <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
                    Min Y (m)
                    <input
                      type="number"
                      step={0.1}
                      value={walkable.minHeightM}
                      onChange={(e) =>
                        commitProject((d) => {
                          ensureWalkableArea(d, activeSplat.id).minHeightM = Number(e.target.value);
                        })
                      }
                      style={numInput}
                    />
                  </label>
                  <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
                    Max Y (m)
                    <input
                      type="number"
                      step={0.1}
                      value={walkable.maxHeightM}
                      onChange={(e) =>
                        commitProject((d) => {
                          ensureWalkableArea(d, activeSplat.id).maxHeightM = Number(e.target.value);
                        })
                      }
                      style={numInput}
                    />
                  </label>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                  <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
                    Pitch Min (° Boden)
                    <input
                      type="number"
                      step={5}
                      min={-85}
                      max={0}
                      value={walkable.pitchLimitDeg[0]}
                      onChange={(e) =>
                        commitProject((d) => {
                          ensureWalkableArea(d, activeSplat.id).pitchLimitDeg[0] = Number(e.target.value);
                        })
                      }
                      style={numInput}
                    />
                  </label>
                  <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
                    Pitch Max (° Decke)
                    <input
                      type="number"
                      step={5}
                      min={0}
                      max={85}
                      value={walkable.pitchLimitDeg[1]}
                      onChange={(e) =>
                        commitProject((d) => {
                          ensureWalkableArea(d, activeSplat.id).pitchLimitDeg[1] = Number(e.target.value);
                        })
                      }
                      style={numInput}
                    />
                  </label>
                </div>
              </div>
            )}
          </div>
        )}
      </aside>
    </div>
  );
};

const secHeader: React.CSSProperties = {
  fontSize: 10.5,
  fontWeight: 700,
  color: '#64748b',
  letterSpacing: '0.04em',
};

const numInput: React.CSSProperties = {
  width: '100%',
  background: '#131b2e',
  color: '#f8fafc',
  border: '1px solid #243047',
  borderRadius: 5,
  padding: '4px 6px',
  fontSize: 11.5,
};

const miniBtn: React.CSSProperties = {
  background: '#1e293b',
  color: '#e2e8f0',
  border: '1px solid #334155',
  borderRadius: 4,
  padding: '2px 6px',
  fontSize: 10.5,
  cursor: 'pointer',
};

function btnStyle(active: boolean): React.CSSProperties {
  return {
    background: active ? '#ff6b00' : '#162033',
    color: '#fff',
    border: '1px solid #29364f',
    borderRadius: 6,
    padding: '5px 9px',
    fontSize: 11.5,
    fontWeight: 600,
    cursor: 'pointer',
  };
}

function tabBtnStyle(active: boolean): React.CSSProperties {
  return {
    flex: 1,
    background: active ? '#131b2e' : 'transparent',
    color: active ? '#f8fafc' : '#64748b',
    border: 'none',
    borderBottom: active ? '2px solid #ff6b00' : '2px solid transparent',
    padding: '8px 6px',
    fontSize: 11.5,
    fontWeight: 700,
    cursor: 'pointer',
  };
}
