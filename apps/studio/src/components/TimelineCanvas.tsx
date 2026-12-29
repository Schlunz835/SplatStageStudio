import React, { useEffect, useRef, useState } from 'react';
import {
  SPLAT_TRANSITION_EFFECT_OPTIONS,
  US_PER_SEC,
  evaluateCameraPath,
  formatTimecode,
  secToUs,
  snapDurationUsToFps,
  snapUsToFps,
  usToFrames,
  usToSec,
  type SplatTransitionEffect,
  type SpvManifest,
  type TimeUs,
  type TransitionType,
  type VisualClip,
} from '@splatstage/core';
import { useProjectStore } from '../store/projectStore';

function formatVisualClipLabel(clip: VisualClip, assets: SpvManifest['assets']): string {
  const name =
    clip.kind === 'video'
      ? assets.videos[clip.assetId]?.name ?? clip.assetId
      : assets.splats[clip.assetId]?.name ?? clip.assetId;
  const icon = clip.kind === 'video' ? '▶' : '◆';
  return `${icon} ${name} (${usToSec(clip.startUs).toFixed(1)}–${usToSec(clip.endUs).toFixed(1)}s)`;
}

function temporalDistance(a: VisualClip, b: VisualClip): number {
  const overlapStart = Math.max(a.startUs, b.startUs);
  const overlapEnd = Math.min(a.endUs, b.endUs);
  if (overlapEnd >= overlapStart) return -1 * (overlapEnd - overlapStart);
  return Math.min(Math.abs(a.endUs - b.startUs), Math.abs(b.endUs - a.startUs));
}

function distToTime(clip: VisualClip, tUs: TimeUs): number {
  if (tUs >= clip.startUs && tUs <= clip.endUs) return 0;
  return Math.min(Math.abs(clip.startUs - tUs), Math.abs(clip.endUs - tUs));
}

const TRACK_ROWS = [
  { id: 'marker', label: 'Marker / Kapitel', height: 26 },
  { id: 'overlay', label: 'V2 Overlay', height: 24 },
  { id: 'visual', label: 'V1 Hauptbild (2D / 3DGS)', height: 40 },
  { id: 'camera', label: 'Kamera-Keyframes', height: 24 },
  { id: 'interaction', label: 'Interaktion (Free Mode)', height: 22 },
  { id: 'speech', label: 'A1 Sprache', height: 26 },
  { id: 'music', label: 'A2 Musik', height: 26 },
  { id: 'ambient', label: 'A3 Atmo', height: 24 },
];

const LABEL_COL_W = 156;
const RULER_H = 22;

type MultiSelectKind = 'visual' | 'audio' | 'overlay' | 'zone' | 'transition' | 'chapter';

interface SelectedTimelineItem {
  kind: MultiSelectKind;
  id: string;
}

interface GroupDragItem {
  kind: MultiSelectKind;
  id: string;
  origStartUs: TimeUs;
  origEndUs?: TimeUs;
}

type DragKind =
  | 'scrub'
  | 'marquee'
  | 'move-group'
  | 'move-visual'
  | 'trim-start-visual'
  | 'trim-end-visual'
  | 'move-audio'
  | 'trim-start-audio'
  | 'trim-end-audio'
  | 'move-overlay'
  | 'trim-start-overlay'
  | 'trim-end-overlay'
  | 'move-zone'
  | 'trim-start-zone'
  | 'trim-end-zone'
  | 'move-keyframe'
  | 'move-chapter';

interface DragOp {
  kind: DragKind;
  id?: string;
  kfIdx?: number;
  startX: number;
  startY?: number;
  origStartUs?: TimeUs;
  origEndUs?: TimeUs;
  origInUs?: TimeUs;
  origRelUs?: TimeUs;
  altTimeStretch?: boolean;
  additive?: boolean;
  baseSelection?: SelectedTimelineItem[];
  groupItems?: GroupDragItem[];
  anchorId?: string;
  altDuplicatePending?: boolean;
  narrowOnClickItem?: SelectedTimelineItem;
  hasMoved?: boolean;
}

interface ChapterHitbox {
  id: string;
  x1: number;
  x2: number;
  timeUs: TimeUs;
}

export const TimelineCanvas: React.FC = () => {
  const project = useProjectStore((s) => s.project);
  const playheadUs = useProjectStore((s) => s.playheadUs);
  const isPlaying = useProjectStore((s) => s.isPlaying);
  const selectedClipId = useProjectStore((s) => s.selectedClipId);
  const selection = useProjectStore((s) => s.selection);
  const selectedKeyframeIndex = useProjectStore((s) => s.selectedKeyframeIndex);
  const zoom = useProjectStore((s) => s.timelineZoomPxPerSec);
  const assetRegistry = useProjectStore((s) => s.assetRegistry);
  const resolveAssetUrl = useProjectStore((s) => s.resolveAssetUrl);

  const setPlayheadUs = useProjectStore((s) => s.setPlayheadUs);
  const setIsPlaying = useProjectStore((s) => s.setIsPlaying);
  const setSelectedClipId = useProjectStore((s) => s.setSelectedClipId);
  const setSelection = useProjectStore((s) => s.setSelection);
  const setSelectedKeyframeIndex = useProjectStore((s) => s.setSelectedKeyframeIndex);
  const setTimelineZoom = useProjectStore((s) => s.setTimelineZoom);
  const commitProject = useProjectStore((s) => s.commitProject);
  const pushUndoSnapshot = useProjectStore((s) => s.pushUndoSnapshot);
  const updateProjectSilent = useProjectStore((s) => s.updateProjectSilent);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragOp | null>(null);
  const chapterHitboxesRef = useRef<ChapterHitbox[]>([]);
  const chapterTitleInputRef = useRef<HTMLInputElement>(null);
  const waveformCacheRef = useRef<Map<string, Float32Array>>(new Map());

  const [selectedChapterId, setSelectedChapterId] = useState<string | null>(null);
  const [multiSelected, setMultiSelected] = useState<SelectedTimelineItem[]>([]);
  const multiSelectedRef = useRef<SelectedTimelineItem[]>([]);
  multiSelectedRef.current = multiSelected;
  const [marqueeBox, setMarqueeBox] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [transitionDraft, setTransitionDraft] = useState<{
    fromClipId: string;
    toClipId: string;
    type: TransitionType;
    effect: SplatTransitionEffect;
    durationSec: number;
    anchor: 'clip' | 'playhead';
    autoOverlap: boolean;
  } | null>(null);
  const [transitionHint, setTransitionHint] = useState<string | null>(null);
  const [magnetEnabled, setMagnetEnabled] = useState(true);
  const [snapGuideUs, setSnapGuideUs] = useState<TimeUs | null>(null);
  const [hoverHint, setHoverHint] = useState<'default' | 'pointer' | 'ew-resize' | 'grab'>('default');
  const [wrapWidth, setWrapWidth] = useState(900);
  const [waveformTick, setWaveformTick] = useState(0);

  const totalH = RULER_H + TRACK_ROWS.reduce((acc, r) => acc + r.height, 0);

  const usToX = (us: TimeUs) => LABEL_COL_W + usToSec(us) * zoom;
  const xToUs = (x: number) =>
    snapUsToFps(Math.max(0, secToUs((x - LABEL_COL_W) / zoom)), project.manifest.project.fps);

  // Decode real audio waveform peaks asynchronously for each audio asset
  useEffect(() => {
    let cancelled = false;
    const decodeAll = async () => {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;

      for (const aud of Object.values(project.manifest.assets.audio)) {
        const url = resolveAssetUrl(aud.src);
        const key = `${aud.id}:${url}`;
        if (waveformCacheRef.current.has(key)) continue;
        try {
          let buf: ArrayBuffer | null = null;
          const local = assetRegistry[aud.src];
          if (local?.bytes) {
            const copy = new Uint8Array(local.bytes.byteLength);
            copy.set(local.bytes);
            buf = copy.buffer;
          } else if (url.startsWith('blob:') || url.startsWith('/')) {
            const res = await fetch(url);
            if (res.ok) buf = await res.arrayBuffer();
          }
          if (!buf || cancelled) continue;
          const ctx = new AudioCtx();
          const audioBuf = await ctx.decodeAudioData(buf);
          const ch = audioBuf.getChannelData(0);
          const bins = 240;
          const peaks = new Float32Array(bins);
          const step = Math.max(1, Math.floor(ch.length / bins));
          for (let b = 0; b < bins; b++) {
            let mx = 0;
            const start = b * step;
            const end = Math.min(ch.length, start + step);
            for (let i = start; i < end; i += Math.max(1, Math.floor(step / 32))) {
              const v = Math.abs(ch[i]);
              if (v > mx) mx = v;
            }
            peaks[b] = mx;
          }
          await ctx.close();
          if (!cancelled) {
            waveformCacheRef.current.set(key, peaks);
            setWaveformTick((t) => t + 1);
          }
        } catch {
          // Ignore non-decodable audio sources
        }
      }
    };
    void decodeAll();
    return () => {
      cancelled = true;
    };
  }, [project.manifest.assets.audio, assetRegistry, resolveAssetUrl]);

  // ResizeObserver so timeline stretches cleanly when window resizes
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => setWrapWidth(wrap.clientWidth || 900));
    ro.observe(wrap);
    setWrapWidth(wrap.clientWidth || 900);
    return () => ro.disconnect();
  }, []);

  const ensurePlayheadVisible = (targetUs: TimeUs) => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const px = usToX(targetUs);
    const minVisibleX = wrap.scrollLeft + LABEL_COL_W + 24;
    const maxVisibleX = wrap.scrollLeft + wrap.clientWidth - 24;
    if (px < minVisibleX) {
      wrap.scrollLeft = Math.max(0, px - LABEL_COL_W - 40);
    } else if (px > maxVisibleX) {
      wrap.scrollLeft = Math.max(0, px - wrap.clientWidth + 60);
    }
  };

  const stepFrames = (deltaFrames: number) => {
    const state = useProjectStore.getState();
    const fps = state.project.manifest.project.fps;
    const frameDurUs = Math.round(US_PER_SEC / fps);
    if (state.isPlaying) setIsPlaying(false);
    const nextUs = snapUsToFps(
      Math.max(0, Math.min(state.project.manifest.project.durationUs, state.playheadUs + deltaFrames * frameDurUs)),
      fps,
    );
    setPlayheadUs(nextUs);
    ensurePlayheadVisible(nextUs);
  };

  const jumpToAdjacentEditPoint = (direction: -1 | 1) => {
    const state = useProjectStore.getState();
    const { manifest } = state.project;
    const points = new Set<TimeUs>([0, manifest.project.durationUs]);
    for (const ch of manifest.timeline.chapters) points.add(ch.timeUs);
    for (const clip of manifest.timeline.visualTrack) {
      points.add(clip.startUs);
      points.add(clip.endUs);
      if (clip.kind === '3dgs' && clip.cameraPath) {
        for (const kf of clip.cameraPath.keyframes) {
          points.add(clip.startUs + kf.tRelUs);
        }
      }
    }
    const sorted = Array.from(points).sort((a, b) => a - b);
    const cur = state.playheadUs;
    const target =
      direction > 0
        ? sorted.find((p) => p > cur + 1_000) ?? manifest.project.durationUs
        : [...sorted].reverse().find((p) => p < cur - 1_000) ?? 0;

    if (state.isPlaying) setIsPlaying(false);
    setPlayheadUs(target);
    ensurePlayheadVisible(target);
  };

  const deleteChapter = (chapterId: string) => {
    commitProject((d) => {
      d.manifest.timeline.chapters = d.manifest.timeline.chapters.filter((c) => c.id !== chapterId);
    });
    setSelectedChapterId((prev) => (prev === chapterId ? null : prev));
  };

  const getEffectiveSelection = (): SelectedTimelineItem[] => {
    if (multiSelectedRef.current.length > 0) return multiSelectedRef.current;
    if (selectedChapterId) return [{ kind: 'chapter', id: selectedChapterId }];
    const sel = useProjectStore.getState().selection;
    if (sel) return [{ kind: sel.kind, id: sel.id }];
    return [];
  };

  const isItemSelected = (kind: MultiSelectKind, id: string): boolean => {
    if (multiSelected.length > 0) {
      return multiSelected.some((it) => it.kind === kind && it.id === id);
    }
    if (kind === 'chapter') return selectedChapterId === id;
    if (kind === 'visual') return (selection?.kind === 'visual' && selection.id === id) || id === selectedClipId;
    return selection?.kind === kind && selection.id === id;
  };

  const applyMultiSelection = (rawItems: SelectedTimelineItem[]) => {
    const seen = new Set<string>();
    const deduped: SelectedTimelineItem[] = [];
    for (const item of rawItems) {
      const key = `${item.kind}:${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }
    multiSelectedRef.current = deduped;
    setMultiSelected(deduped);
    if (deduped.length === 0) {
      setSelectedChapterId(null);
      setSelection(null);
      return;
    }
    const last = deduped[deduped.length - 1];
    setSelectedChapterId(last.kind === 'chapter' ? last.id : null);
    setSelection({ kind: last.kind, id: last.id });
    if (last.kind === 'visual') {
      setSelectedClipId(last.id);
    }
  };

  const toggleShiftSelection = (item: SelectedTimelineItem) => {
    const current = getEffectiveSelection();
    const exists = current.some((it) => it.kind === item.kind && it.id === item.id);
    const next = exists
      ? current.filter((it) => !(it.kind === item.kind && it.id === item.id))
      : [...current, item];
    applyMultiSelection(next);
  };

  const getGroupItemBounds = (item: SelectedTimelineItem): GroupDragItem | null => {
    const { manifest } = useProjectStore.getState().project;
    if (item.kind === 'visual') {
      const c = manifest.timeline.visualTrack.find((x) => x.id === item.id);
      return c ? { kind: item.kind, id: item.id, origStartUs: c.startUs, origEndUs: c.endUs } : null;
    }
    if (item.kind === 'audio') {
      const a = manifest.timeline.audioTrack.find((x) => x.id === item.id);
      return a ? { kind: item.kind, id: item.id, origStartUs: a.startUs, origEndUs: a.endUs } : null;
    }
    if (item.kind === 'overlay') {
      const o = (manifest.timeline.overlayTrack ?? []).find((x) => x.id === item.id);
      return o ? { kind: item.kind, id: item.id, origStartUs: o.startUs, origEndUs: o.endUs } : null;
    }
    if (item.kind === 'zone') {
      const z = manifest.timeline.interactionZones.find((x) => x.id === item.id);
      return z ? { kind: item.kind, id: item.id, origStartUs: z.startUs, origEndUs: z.endUs } : null;
    }
    if (item.kind === 'transition') {
      const t = manifest.timeline.transitions.find((x) => x.id === item.id);
      return t ? { kind: item.kind, id: item.id, origStartUs: t.startUs, origEndUs: t.startUs + t.durationUs } : null;
    }
    if (item.kind === 'chapter') {
      const ch = manifest.timeline.chapters.find((x) => x.id === item.id);
      return ch ? { kind: item.kind, id: item.id, origStartUs: ch.timeUs } : null;
    }
    return null;
  };

  const deleteSelectedItem = () => {
    const items = getEffectiveSelection();
    if (items.length === 0) return;
    const visIds = new Set(items.filter((i) => i.kind === 'visual').map((i) => i.id));
    const audIds = new Set(items.filter((i) => i.kind === 'audio').map((i) => i.id));
    const ovIds = new Set(items.filter((i) => i.kind === 'overlay').map((i) => i.id));
    const trIds = new Set(items.filter((i) => i.kind === 'transition').map((i) => i.id));
    const izIds = new Set(items.filter((i) => i.kind === 'zone').map((i) => i.id));
    const chIds = new Set(items.filter((i) => i.kind === 'chapter').map((i) => i.id));

    commitProject((d) => {
      if (visIds.size > 0) {
        d.manifest.timeline.visualTrack = d.manifest.timeline.visualTrack.filter((c) => !visIds.has(c.id));
        d.manifest.timeline.transitions = d.manifest.timeline.transitions.filter(
          (t) => !visIds.has(t.fromClipId) && !visIds.has(t.toClipId),
        );
      }
      if (audIds.size > 0) {
        d.manifest.timeline.audioTrack = d.manifest.timeline.audioTrack.filter((a) => !audIds.has(a.id));
      }
      if (ovIds.size > 0) {
        d.manifest.timeline.overlayTrack = (d.manifest.timeline.overlayTrack ?? []).filter((o) => !ovIds.has(o.id));
      }
      if (trIds.size > 0) {
        d.manifest.timeline.transitions = d.manifest.timeline.transitions.filter((t) => !trIds.has(t.id));
      }
      if (izIds.size > 0) {
        d.manifest.timeline.interactionZones = d.manifest.timeline.interactionZones.filter((z) => !izIds.has(z.id));
      }
      if (chIds.size > 0) {
        d.manifest.timeline.chapters = d.manifest.timeline.chapters.filter((c) => !chIds.has(c.id));
      }
    });
    applyMultiSelection([]);
  };

  // Keyboard shortcuts (safely disabled while Pilot Mode or Match-Cut Modal is active!)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      const state = useProjectStore.getState();
      if (state.workspace !== 'cut' || state.matchCutModalOpen || state.pilotMode) return;

      if (e.code === 'Space') {
        e.preventDefault();
        setIsPlaying(!state.isPlaying);
      } else if (e.code === 'KeyK') {
        setIsPlaying(false);
      } else if (e.code === 'KeyL') {
        setIsPlaying(true);
      } else if (e.code === 'KeyJ') {
        setPlayheadUs(state.playheadUs - secToUs(1));
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        stepFrames(e.shiftKey ? -10 : -1);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        stepFrames(e.shiftKey ? 10 : 1);
      } else if (e.code === 'ArrowUp') {
        e.preventDefault();
        jumpToAdjacentEditPoint(-1);
      } else if (e.code === 'ArrowDown') {
        e.preventDefault();
        jumpToAdjacentEditPoint(1);
      } else if (e.code === 'Home') {
        e.preventDefault();
        setIsPlaying(false);
        setPlayheadUs(0);
        ensurePlayheadVisible(0);
      } else if (e.code === 'End') {
        e.preventDefault();
        setIsPlaying(false);
        setPlayheadUs(state.project.manifest.project.durationUs);
        ensurePlayheadVisible(state.project.manifest.project.durationUs);
      } else if (e.code === 'KeyS') {
        splitClipAtPlayhead();
      } else if (e.code === 'KeyN') {
        setMagnetEnabled((prev) => !prev);
      } else if (e.code === 'Delete' || e.code === 'Backspace') {
        e.preventDefault();
        deleteSelectedItem();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setIsPlaying, setPlayheadUs, selectedChapterId, zoom]);

  // Alt / Ctrl / Cmd + Mouse Wheel (and Trackpad pinch) zoom anchored under pointer
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.altKey && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (Math.abs(e.deltaY) < 0.01) return;

      const oldZoom = useProjectStore.getState().timelineZoomPxPerSec;
      const rect = wrap.getBoundingClientRect();
      const pointerOffsetX = e.clientX - rect.left;
      const contentX = wrap.scrollLeft + pointerOffsetX;
      const anchorSec = Math.max(0, (contentX - LABEL_COL_W) / oldZoom);

      let nextZoom = Math.max(20, Math.min(800, Math.round(oldZoom * Math.exp(-e.deltaY * 0.0025))));
      if (nextZoom === oldZoom) {
        nextZoom = Math.max(20, Math.min(800, oldZoom + (e.deltaY < 0 ? 4 : -4)));
      }
      if (nextZoom === oldZoom) return;

      setTimelineZoom(nextZoom);
      requestAnimationFrame(() => {
        wrap.scrollLeft = Math.max(0, LABEL_COL_W + anchorSec * nextZoom - pointerOffsetX);
      });
    };
    wrap.addEventListener('wheel', onWheel, { passive: false });
    return () => wrap.removeEventListener('wheel', onWheel);
  }, [setTimelineZoom]);

  const splitClipAtPlayhead = () => {
    const t = useProjectStore.getState().playheadUs;
    commitProject((d) => {
      const idx = d.manifest.timeline.visualTrack.findIndex(
        (c) => t > c.startUs + 200_000 && t < c.endUs - 200_000,
      );
      if (idx < 0) return;
      const orig = d.manifest.timeline.visualTrack[idx];
      const relSplitUs = t - orig.startUs;
      const right = JSON.parse(JSON.stringify(orig)) as typeof orig;
      right.id = `${orig.id}_split_${Date.now()}`;

      if (orig.kind === 'video') {
        right.inUs = (orig.inUs ?? 0) + relSplitUs;
      } else if (orig.kind === '3dgs' && orig.cameraPath && right.cameraPath) {
        // Properly evaluate camera pose at split point and shift right keyframes by -relSplitUs!
        const splitPose = evaluateCameraPath(orig.cameraPath, relSplitUs);
        const leftKfs = orig.cameraPath.keyframes.filter((k) => k.tRelUs < relSplitUs - 20_000);
        leftKfs.push({
          id: `kf_split_L_${Date.now()}`,
          tRelUs: relSplitUs,
          pos: [...splitPose.pos],
          rotQuat: [...splitPose.rotQuat],
          fovVerticalDeg: splitPose.fovVerticalDeg,
          sensorWidthMm: splitPose.sensorWidthMm,
          focalMm: splitPose.focalMm,
        });
        const rightKfs = right.cameraPath.keyframes
          .filter((k) => k.tRelUs > relSplitUs + 20_000)
          .map((k) => ({ ...k, tRelUs: k.tRelUs - relSplitUs }));
        rightKfs.unshift({
          id: `kf_split_R_${Date.now()}`,
          tRelUs: 0,
          pos: [...splitPose.pos],
          rotQuat: [...splitPose.rotQuat],
          fovVerticalDeg: splitPose.fovVerticalDeg,
          sensorWidthMm: splitPose.sensorWidthMm,
          focalMm: splitPose.focalMm,
        });
        orig.cameraPath.keyframes = leftKfs;
        right.cameraPath.keyframes = rightKfs;
      }

      orig.endUs = t;
      right.startUs = t;
      d.manifest.timeline.visualTrack.splice(idx + 1, 0, right);
    });
  };

  const detachAudioFromSelectedVideo = () => {
    const clip = project.manifest.timeline.visualTrack.find((c) => c.id === selectedClipId);
    if (!clip || clip.kind !== 'video') return;
    const vAsset = project.manifest.assets.videos[clip.assetId];
    if (!vAsset) return;
    const newClipId = `ac_detached_${Date.now()}`;
    commitProject((d) => {
      const audId = `aud_detached_${Date.now()}`;
      const va = d.manifest.assets.videos[clip.assetId];
      if (va) va.hasAudio = false;
      d.manifest.assets.audio[audId] = {
        id: audId,
        name: `${vAsset.name ?? vAsset.id} (Ton)`,
        src: vAsset.src,
        mime: 'audio/mp4',
        category: 'speech',
        durationUs: vAsset.durationUs,
      };
      d.manifest.timeline.audioTrack.push({
        id: newClipId,
        assetId: audId,
        startUs: clip.startUs,
        endUs: clip.endUs,
        inUs: clip.inUs ?? 0,
      });
    });
    setSelection({ kind: 'audio', id: newClipId });
  };

  const addChapterAtPlayhead = () => {
    const id = `ch_${Date.now()}`;
    const isAt3D = project.manifest.timeline.visualTrack.some(
      (c) => c.kind === '3dgs' && playheadUs >= c.startUs && playheadUs <= c.endUs,
    );
    commitProject((d) => {
      d.manifest.timeline.chapters.push({
        id,
        title: `Kapitel ${d.manifest.timeline.chapters.length + 1}`,
        timeUs: playheadUs,
        is3D: isAt3D,
      });
      d.manifest.timeline.chapters.sort((a, b) => a.timeUs - b.timeUs);
    });
    setSelectedChapterId(id);
  };

  const addOverlayAtPlayhead = () => {
    const id = `ov_${Date.now()}`;
    commitProject((d) => {
      const fps = d.manifest.project.fps;
      const startUs = snapUsToFps(playheadUs, fps);
      d.manifest.timeline.overlayTrack = d.manifest.timeline.overlayTrack ?? [];
      d.manifest.timeline.overlayTrack.push({
        id,
        title: 'Neuer Titel',
        subtitle: 'Untertitel / Rauminfo',
        startUs,
        endUs: Math.min(
          snapUsToFps(d.manifest.project.durationUs, fps),
          startUs + snapDurationUsToFps(secToUs(3.5), fps, 1),
        ),
        position: 'bottom-left',
      });
    });
    setSelection({ kind: 'overlay', id });
  };

  const addZoneAtPlayhead = () => {
    const splatClip =
      project.manifest.timeline.visualTrack.find(
        (c) => c.kind === '3dgs' && playheadUs >= c.startUs && playheadUs <= c.endUs,
      ) ?? project.manifest.timeline.visualTrack.find((c) => c.kind === '3dgs');
    if (!splatClip) return;
    const id = `iz_${Date.now()}`;
    commitProject((d) => {
      const fps = d.manifest.project.fps;
      const wa =
        d.manifest.spatialInteraction.walkableAreas.find((w) => w.splatId === splatClip.assetId) ??
        d.manifest.spatialInteraction.walkableAreas[0];
      const startUs = snapUsToFps(Math.max(splatClip.startUs, playheadUs), fps);
      d.manifest.timeline.interactionZones.push({
        id,
        segmentId: splatClip.id,
        startUs,
        endUs: Math.min(
          snapUsToFps(splatClip.endUs, fps),
          startUs + snapDurationUsToFps(secToUs(6), fps, 1),
        ),
        freeModeAllowed: true,
        clockBehavior: 'pause',
        navigationMode: 'walk',
        autoReturnAfterInactivityUs: snapUsToFps(secToUs(15), fps),
        walkableAreaId: wa?.id ?? '',
      });
    });
    setSelection({ kind: 'zone', id });
  };

  const addTransitionBetweenClips = () => {
    if (transitionDraft) {
      setTransitionDraft(null);
      setTransitionHint(null);
      return;
    }

    const sorted = [...project.manifest.timeline.visualTrack].sort((a, b) => a.startUs - b.startUs);
    if (sorted.length < 2) {
      setTransitionHint('Mindestens 2 Clips auf der V1-Spur nötig, um einen Übergang anzulegen.');
      return;
    }
    setTransitionHint(null);

    let fromClip: VisualClip | undefined;
    let toClip: VisualClip | undefined;

    const selVisualId =
      selection?.kind === 'visual' ? selection.id : selectedClipId;
    const selClip = selVisualId ? sorted.find((c) => c.id === selVisualId) : undefined;

    if (selClip) {
      const others = sorted.filter((c) => c.id !== selClip.id);
      if (selClip.kind === '3dgs') {
        toClip = selClip;
        const videoCandidates = others.filter((c) => c.kind === 'video');
        if (videoCandidates.length > 0) {
          fromClip = [...videoCandidates].sort((a, b) => temporalDistance(a, selClip) - temporalDistance(b, selClip))[0];
        } else {
          const prevOthers = others.filter((c) => c.startUs <= selClip.startUs);
          fromClip = prevOthers.length > 0 ? prevOthers[prevOthers.length - 1] : others[0];
        }
      } else {
        fromClip = selClip;
        const splatCandidates = others.filter((c) => c.kind === '3dgs');
        if (splatCandidates.length > 0) {
          toClip = [...splatCandidates].sort((a, b) => temporalDistance(a, selClip) - temporalDistance(b, selClip))[0];
        } else {
          const nextOthers = others.filter((c) => c.startUs >= selClip.startUs);
          toClip = nextOthers.length > 0 ? nextOthers[0] : others[others.length - 1];
        }
      }
    } else {
      const videos = sorted.filter((c) => c.kind === 'video');
      const splats = sorted.filter((c) => c.kind === '3dgs');
      if (videos.length > 0 && splats.length > 0) {
        const bestVid = [...videos].sort((a, b) => distToTime(a, playheadUs) - distToTime(b, playheadUs))[0];
        const bestSplat = [...splats].sort((a, b) => distToTime(a, playheadUs) - distToTime(b, playheadUs))[0];
        if (bestVid.startUs <= bestSplat.startUs) {
          fromClip = bestVid;
          toClip = bestSplat;
        } else {
          fromClip = bestSplat;
          toClip = bestVid;
        }
      } else {
        const ordered = [...sorted].sort((a, b) => distToTime(a, playheadUs) - distToTime(b, playheadUs));
        const pair = [ordered[0], ordered[1]].sort((a, b) => a.startUs - b.startUs);
        fromClip = pair[0];
        toClip = pair[1];
      }
    }

    if (!fromClip || !toClip || fromClip.id === toClip.id) return;
    const isMixed = fromClip.kind !== toClip.kind;
    setTransitionDraft({
      fromClipId: fromClip.id,
      toClipId: toClip.id,
      type: isMixed ? 'match-dissolve' : 'crossfade',
      effect: isMixed ? 'radial-edges' : 'dissolve',
      durationSec: 1.2,
      anchor: 'clip',
      autoOverlap: true,
    });
  };

  const confirmCreateTransition = () => {
    if (!transitionDraft) return;
    const { fromClipId, toClipId, type, effect, durationSec, anchor, autoOverlap } = transitionDraft;
    if (!fromClipId || !toClipId || fromClipId === toClipId) return;

    const fps = project.manifest.project.fps;
    const id = `tr_${Date.now()}`;
    const durUs = snapDurationUsToFps(secToUs(Number.isFinite(durationSec) ? durationSec : 1.2), fps, 1);
    let createdStartUs = snapUsToFps(playheadUs, fps);

    commitProject((d) => {
      const fromClip = d.manifest.timeline.visualTrack.find((c) => c.id === fromClipId);
      const toClip = d.manifest.timeline.visualTrack.find((c) => c.id === toClipId);
      if (!fromClip || !toClip) return;

      const overlapStart = Math.max(fromClip.startUs, toClip.startUs);
      const overlapEnd = Math.min(fromClip.endUs, toClip.endUs);
      if (anchor === 'playhead') {
        createdStartUs = snapUsToFps(playheadUs, fps);
      } else if (overlapEnd > overlapStart) {
        createdStartUs = snapUsToFps(overlapStart, fps);
      } else if (fromClip.startUs <= toClip.startUs) {
        createdStartUs = snapUsToFps(toClip.startUs, fps);
      } else {
        createdStartUs = snapUsToFps(fromClip.startUs, fps);
      }

      if (autoOverlap) {
        if (fromClip.startUs > createdStartUs) fromClip.startUs = createdStartUs;
        fromClip.endUs = Math.max(fromClip.endUs, createdStartUs + durUs);
        if (toClip.startUs > createdStartUs) toClip.startUs = createdStartUs;
        toClip.endUs = Math.max(toClip.endUs, createdStartUs + durUs);
        d.manifest.project.durationUs = Math.max(
          d.manifest.project.durationUs,
          fromClip.endUs,
          toClip.endUs,
        );
      }

      d.manifest.timeline.transitions.push({
        id,
        type,
        effect,
        fromClipId,
        toClipId,
        startUs: createdStartUs,
        durationUs: durUs,
        curve: 'smoothstep',
        cameraMoveDelayUs: type === 'match-dissolve' ? snapUsToFps(secToUs(0.8), fps) : 0,
        frameOpenAfterUs: type === 'match-dissolve' ? snapUsToFps(secToUs(0.5), fps) : 0,
      });
    });

    setSelection({ kind: 'transition', id });
    setPlayheadUs(createdStartUs);
    setTransitionDraft(null);
    setTransitionHint(null);
  };

  const selectedChapter =
    project.manifest.timeline.chapters.find((c) => c.id === selectedChapterId) ?? null;

  // Compute row bounds dynamically
  const getRowBounds = () => {
    const map: Record<string, { y: number; h: number }> = {};
    let yCursor = RULER_H;
    for (const row of TRACK_ROWS) {
      map[row.id] = { y: yCursor, h: row.height };
      yCursor += row.height;
    }
    return map;
  };

  // Draw 60-fps Canvas 2D timeline
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const width = Math.max(wrapWidth, usToX(project.manifest.project.durationUs) + 140);
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = totalH * dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${totalH}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#080c15';
    ctx.fillRect(0, 0, width, totalH);

    // Ruler
    ctx.fillStyle = '#0f1626';
    ctx.fillRect(0, 0, width, RULER_H);
    ctx.strokeStyle = '#1e293b';
    ctx.beginPath();
    ctx.moveTo(0, RULER_H);
    ctx.lineTo(width, RULER_H);
    ctx.stroke();

    const maxSec = Math.ceil(usToSec(project.manifest.project.durationUs)) + 2;
    const fps = project.manifest.project.fps;
    const frameUs = Math.round(US_PER_SEC / fps);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '10px monospace';
    for (let s = 0; s <= maxSec; s++) {
      const x = usToX(secToUs(s));
      ctx.strokeStyle = s % 5 === 0 ? '#475569' : '#1e293b';
      ctx.beginPath();
      ctx.moveTo(x, s % 5 === 0 ? 4 : 11);
      ctx.lineTo(x, RULER_H);
      ctx.stroke();
      if (zoom >= 100 || s % 2 === 0) ctx.fillText(`${s}s`, x + 3, 12);

      if (zoom >= 260 && s < maxSec) {
        for (let f = 1; f < fps; f++) {
          const fx = usToX(secToUs(s) + f * frameUs);
          const isMajorFrame = f % 5 === 0;
          ctx.strokeStyle = isMajorFrame ? '#334155' : '#172033';
          ctx.beginPath();
          ctx.moveTo(fx, isMajorFrame ? 14 : 17);
          ctx.lineTo(fx, RULER_H);
          ctx.stroke();
          if (zoom >= 480 && isMajorFrame) {
            ctx.fillStyle = '#64748b';
            ctx.fillText(`:${String(f).padStart(2, '0')}`, fx + 2, 12);
            ctx.fillStyle = '#94a3b8';
          }
        }
      }
    }

    // Track rows
    const rowYMap = getRowBounds();
    TRACK_ROWS.forEach((row, i) => {
      const { y, h } = rowYMap[row.id];
      ctx.fillStyle = i % 2 === 0 ? '#0b101b' : '#090e18';
      ctx.fillRect(LABEL_COL_W, y, width - LABEL_COL_W, h);

      ctx.fillStyle = '#0d1422';
      ctx.fillRect(0, y, LABEL_COL_W, h);
      ctx.fillStyle = '#94a3b8';
      ctx.font = '11px sans-serif';
      ctx.fillText(row.label, 10, y + h / 2 + 4);

      ctx.strokeStyle = '#162033';
      ctx.beginPath();
      ctx.moveTo(0, y + h);
      ctx.lineTo(width, y + h);
      ctx.stroke();
    });

    // Chapters
    const markerRow = rowYMap.marker;
    const hitboxes: ChapterHitbox[] = [];
    ctx.font = 'bold 10.5px sans-serif';
    for (const ch of project.manifest.timeline.chapters) {
      const cx = usToX(ch.timeUs);
      const isSelected = isItemSelected('chapter', ch.id);
      const textW = ctx.measureText(ch.title).width;
      const chipW = Math.max(46, Math.round(textW + 18));
      const chipY = markerRow.y + 3;
      const chipH = markerRow.h - 6;

      if (isSelected) {
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 107, 0, 0.45)';
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(cx, markerRow.y);
        ctx.lineTo(cx, totalH);
        ctx.stroke();
        ctx.restore();
      }

      ctx.fillStyle = isSelected
        ? 'rgba(255, 107, 0, 0.28)'
        : ch.is3D
          ? 'rgba(34, 197, 94, 0.22)'
          : 'rgba(59, 130, 246, 0.24)';
      ctx.fillRect(cx, chipY, chipW, chipH);
      ctx.strokeStyle = isSelected ? '#ff6b00' : ch.is3D ? '#22c55e' : '#3b82f6';
      ctx.lineWidth = isSelected ? 1.8 : 1;
      ctx.strokeRect(cx, chipY, chipW, chipH);
      ctx.lineWidth = 1;
      ctx.fillStyle = isSelected ? '#ff6b00' : ch.is3D ? '#22c55e' : '#3b82f6';
      ctx.fillRect(cx, chipY, 5, chipH);
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(ch.title, cx + 9, markerRow.y + 16);

      hitboxes.push({ id: ch.id, x1: cx, x2: cx + chipW, timeUs: ch.timeUs });
    }
    chapterHitboxesRef.current = hitboxes;

    // V2 Overlays
    const ovRow = rowYMap.overlay;
    for (const ov of project.manifest.timeline.overlayTrack ?? []) {
      const x1 = usToX(ov.startUs);
      const w = Math.max(10, usToX(ov.endUs) - x1);
      const isSel = isItemSelected('overlay', ov.id);
      ctx.fillStyle = 'rgba(168, 85, 247, 0.35)';
      ctx.strokeStyle = isSel ? '#ff6b00' : '#a855f7';
      ctx.lineWidth = isSel ? 2 : 1;
      ctx.fillRect(x1, ovRow.y + 3, w, ovRow.h - 6);
      ctx.strokeRect(x1, ovRow.y + 3, w, ovRow.h - 6);
      ctx.lineWidth = 1;
      ctx.fillStyle = '#f3e8ff';
      ctx.font = '10px sans-serif';
      ctx.fillText(ov.title, x1 + 5, ovRow.y + 15);
    }

    // V1 Visual Track
    const visRow = rowYMap.visual;
    for (const clip of project.manifest.timeline.visualTrack) {
      const x1 = usToX(clip.startUs);
      const w = Math.max(12, usToX(clip.endUs) - x1);
      const isSel = isItemSelected('visual', clip.id);
      ctx.fillStyle = clip.kind === 'video' ? 'rgba(59, 130, 246, 0.38)' : 'rgba(34, 197, 94, 0.35)';
      ctx.fillRect(x1, visRow.y + 4, w, visRow.h - 8);
      ctx.strokeStyle = isSel ? '#ff6b00' : clip.kind === 'video' ? '#3b82f6' : '#22c55e';
      ctx.lineWidth = isSel ? 2 : 1;
      ctx.strokeRect(x1, visRow.y + 4, w, visRow.h - 8);
      ctx.lineWidth = 1;

      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 11px sans-serif';
      const clipDisplayName =
        clip.kind === 'video'
          ? project.manifest.assets.videos[clip.assetId]?.name ?? clip.assetId
          : project.manifest.assets.splats[clip.assetId]?.name ?? clip.assetId;
      ctx.fillText(clip.kind === 'video' ? `▶ ${clipDisplayName}` : `◆ 3DGS: ${clipDisplayName}`, x1 + 6, visRow.y + 23);

      // Camera Keyframes (diamonds on Camera track)
      if (clip.kind === '3dgs' && clip.cameraPath) {
        const camRow = rowYMap.camera;
        const kfs = clip.cameraPath.keyframes;
        for (let i = 0; i < kfs.length; i++) {
          const kx = usToX(clip.startUs + kfs[i].tRelUs);
          const ky = camRow.y + camRow.h / 2;
          const kfSel = clip.id === selectedClipId && selectedKeyframeIndex === i;
          ctx.fillStyle = kfSel ? '#ff6b00' : kfs[i].isMatchCut ? '#f59e0b' : '#38bdf8';
          ctx.beginPath();
          ctx.moveTo(kx, ky - 6);
          ctx.lineTo(kx + 6, ky);
          ctx.lineTo(kx, ky + 6);
          ctx.lineTo(kx - 6, ky);
          ctx.closePath();
          ctx.fill();
          if (kfSel) {
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.lineWidth = 1;
          }
        }
      }
    }

    // Transitions (hatched orange overlay)
    for (const tr of project.manifest.timeline.transitions) {
      const tx1 = usToX(tr.startUs);
      const tw = Math.max(10, usToX(tr.startUs + tr.durationUs) - tx1);
      const isSel = isItemSelected('transition', tr.id);
      ctx.fillStyle = isSel ? 'rgba(255, 107, 0, 0.55)' : 'rgba(255, 107, 0, 0.34)';
      ctx.fillRect(tx1, visRow.y + 4, tw, visRow.h - 8);
      ctx.strokeStyle = isSel ? '#ffffff' : '#ff6b00';
      ctx.lineWidth = isSel ? 2 : 1;
      ctx.strokeRect(tx1, visRow.y + 4, tw, visRow.h - 8);
      ctx.lineWidth = 1;
      if (tw >= 16) {
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 11px sans-serif';
        ctx.fillText('⇄', tx1 + Math.max(3, tw / 2 - 5), visRow.y + 23);
      }
    }

    // Interaction Zones
    const izRow = rowYMap.interaction;
    for (const iz of project.manifest.timeline.interactionZones) {
      const ix1 = usToX(iz.startUs);
      const iw = Math.max(10, usToX(iz.endUs) - ix1);
      const isSel = isItemSelected('zone', iz.id);
      ctx.fillStyle = iz.freeModeAllowed ? 'rgba(234, 179, 8, 0.28)' : 'rgba(100, 116, 139, 0.28)';
      ctx.strokeStyle = isSel ? '#ff6b00' : '#eab308';
      ctx.lineWidth = isSel ? 2 : 1;
      ctx.fillRect(ix1, izRow.y + 3, iw, izRow.h - 6);
      ctx.strokeRect(ix1, izRow.y + 3, iw, izRow.h - 6);
      ctx.lineWidth = 1;
      ctx.fillStyle = '#fef08a';
      ctx.font = '10px sans-serif';
      ctx.fillText(
        iz.freeModeAllowed ? `Free (${iz.clockBehavior} · ${iz.navigationMode})` : 'Gesperrt',
        ix1 + 5,
        izRow.y + 14,
      );
    }

    // Audio Tracks with real decoded waveforms (and smooth fallback if still decoding)
    for (const ac of project.manifest.timeline.audioTrack) {
      const asset = project.manifest.assets.audio[ac.assetId];
      const cat = asset?.category ?? 'ambient';
      const row = cat === 'speech' ? rowYMap.speech : cat === 'music' ? rowYMap.music : rowYMap.ambient;
      const ax1 = usToX(ac.startUs);
      const aw = Math.max(10, usToX(ac.endUs) - ax1);
      const isSel = isItemSelected('audio', ac.id);
      ctx.fillStyle = cat === 'speech' ? 'rgba(244, 114, 182, 0.28)' : 'rgba(56, 189, 248, 0.25)';
      ctx.strokeStyle = isSel ? '#ff6b00' : cat === 'speech' ? '#f472b6' : '#38bdf8';
      ctx.lineWidth = isSel ? 2 : 1;
      ctx.fillRect(ax1, row.y + 3, aw, row.h - 6);
      ctx.strokeRect(ax1, row.y + 3, aw, row.h - 6);
      ctx.lineWidth = 1;

      const peaks = asset ? waveformCacheRef.current.get(`${asset.id}:${resolveAssetUrl(asset.src)}`) : undefined;
      ctx.beginPath();
      const midY = row.y + row.h / 2;
      ctx.strokeStyle = cat === 'speech' ? 'rgba(244, 114, 182, 0.85)' : 'rgba(56, 189, 248, 0.85)';
      for (let x = ax1 + 2; x < ax1 + aw - 2; x += 3) {
        const frac = (x - ax1) / Math.max(1, aw);
        const val = peaks
          ? peaks[Math.min(peaks.length - 1, Math.floor(frac * peaks.length))]
          : (Math.sin(x * 0.23) * 0.35 + 0.45);
        const amp = Math.max(1.5, Math.min(row.h * 0.36, val * row.h * 0.42));
        ctx.moveTo(x, midY - amp);
        ctx.lineTo(x, midY + amp);
      }
      ctx.stroke();
    }

    // Magnetic Snap Guide Line
    if (snapGuideUs !== null) {
      const sx = usToX(snapGuideUs);
      ctx.save();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, totalH);
      ctx.stroke();
      ctx.restore();
    }

    // Marquee selection box
    if (marqueeBox) {
      ctx.save();
      const bx = marqueeBox.x1;
      const by = marqueeBox.y1;
      const bw = marqueeBox.x2 - marqueeBox.x1;
      const bh = marqueeBox.y2 - marqueeBox.y1;
      ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(bx, by, bw, bh);
      ctx.restore();
    }

    // Playhead
    const px = usToX(playheadUs);
    ctx.strokeStyle = '#ff6b00';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, totalH);
    ctx.stroke();
    ctx.fillStyle = '#ff6b00';
    ctx.beginPath();
    ctx.moveTo(px - 6, 0);
    ctx.lineTo(px + 6, 0);
    ctx.lineTo(px, 10);
    ctx.closePath();
    ctx.fill();
  }, [project, playheadUs, selectedClipId, selection, multiSelected, marqueeBox, selectedKeyframeIndex, selectedChapterId, snapGuideUs, zoom, totalH, wrapWidth, waveformTick, resolveAssetUrl]);

  const findHitChapter = (x: number): ChapterHitbox | undefined => {
    const boxes = chapterHitboxesRef.current;
    for (let i = boxes.length - 1; i >= 0; i--) {
      if (x >= boxes[i].x1 - 3 && x <= boxes[i].x2 + 3) return boxes[i];
    }
    return undefined;
  };

  const collectSnapTargets = (excludeIds?: string | Set<string>): TimeUs[] => {
    const isExcluded = (id: string) =>
      excludeIds instanceof Set ? excludeIds.has(id) : excludeIds === id;
    const { manifest } = useProjectStore.getState().project;
    const targets: TimeUs[] = [0, useProjectStore.getState().playheadUs];
    for (const ch of manifest.timeline.chapters) {
      if (!isExcluded(ch.id)) targets.push(ch.timeUs);
    }
    for (const c of manifest.timeline.visualTrack) {
      if (isExcluded(c.id)) continue;
      targets.push(c.startUs, c.endUs);
    }
    for (const a of manifest.timeline.audioTrack) {
      if (isExcluded(a.id)) continue;
      targets.push(a.startUs, a.endUs);
    }
    for (const o of manifest.timeline.overlayTrack ?? []) {
      if (isExcluded(o.id)) continue;
      targets.push(o.startUs, o.endUs);
    }
    for (const z of manifest.timeline.interactionZones) {
      if (isExcluded(z.id)) continue;
      targets.push(z.startUs, z.endUs);
    }
    return targets;
  };

  const snapPointUs = (
    rawUs: TimeUs,
    excludeIds?: string | Set<string>,
    thresholdPx = 10,
  ): { timeUs: TimeUs; snappedTo: TimeUs | null } => {
    const fps = project.manifest.project.fps;
    if (!magnetEnabled) {
      return { timeUs: snapUsToFps(rawUs, fps), snappedTo: null };
    }
    const rawX = usToX(rawUs);
    let bestTarget: TimeUs | null = null;
    let bestPxDist = thresholdPx + 1;
    for (const target of collectSnapTargets(excludeIds)) {
      const dist = Math.abs(usToX(target) - rawX);
      if (dist <= thresholdPx && dist < bestPxDist) {
        bestPxDist = dist;
        bestTarget = target;
      }
    }
    if (bestTarget !== null) {
      return { timeUs: snapUsToFps(bestTarget, fps), snappedTo: bestTarget };
    }
    return { timeUs: snapUsToFps(rawUs, fps), snappedTo: null };
  };

  const snapMoveRangeUs = (
    rawStartUs: TimeUs,
    durUs: TimeUs,
    excludeIds?: string | Set<string>,
    thresholdPx = 10,
  ): { startUs: TimeUs; snappedTo: TimeUs | null } => {
    const fps = project.manifest.project.fps;
    if (!magnetEnabled) {
      return { startUs: Math.max(0, snapUsToFps(rawStartUs, fps)), snappedTo: null };
    }
    const startX = usToX(rawStartUs);
    const endX = usToX(rawStartUs + durUs);
    let bestStart: TimeUs | null = null;
    let bestGuide: TimeUs | null = null;
    let bestPxDist = thresholdPx + 1;
    for (const target of collectSnapTargets(excludeIds)) {
      const tx = usToX(target);
      const dStart = Math.abs(tx - startX);
      if (dStart <= thresholdPx && dStart < bestPxDist) {
        bestPxDist = dStart;
        bestStart = target;
        bestGuide = target;
      }
      const dEnd = Math.abs(tx - endX);
      if (dEnd <= thresholdPx && dEnd < bestPxDist && target - durUs >= 0) {
        bestPxDist = dEnd;
        bestStart = target - durUs;
        bestGuide = target;
      }
    }
    if (bestStart !== null) {
      return { startUs: Math.max(0, snapUsToFps(bestStart, fps)), snappedTo: bestGuide };
    }
    return { startUs: Math.max(0, snapUsToFps(rawStartUs, fps)), snappedTo: null };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < LABEL_COL_W) return;

    const rows = getRowBounds();
    const clickUs = xToUs(x);

    // 0. Ruler scrubbing
    if (y < RULER_H) {
      dragRef.current = { kind: 'scrub', startX: x };
      e.currentTarget.setPointerCapture(e.pointerId);
      setPlayheadUs(clickUs);
      return;
    }

    const startGroupDrag = (hitItem: SelectedTimelineItem) => {
      if (e.shiftKey) {
        toggleShiftSelection(hitItem);
        return;
      }
      const curMulti = multiSelectedRef.current;
      const inMulti = curMulti.length > 1 && curMulti.some((it) => it.kind === hitItem.kind && it.id === hitItem.id);
      if (!inMulti) {
        applyMultiSelection([hitItem]);
      }
      const activeItems = inMulti ? curMulti : [hitItem];
      const groupItems: GroupDragItem[] = [];
      for (const it of activeItems) {
        const b = getGroupItemBounds(it);
        if (b) groupItems.push(b);
      }
      if (groupItems.length === 0) return;
      if (!e.altKey) pushUndoSnapshot();
      dragRef.current = {
        kind: 'move-group',
        startX: x,
        startY: y,
        anchorId: `${hitItem.kind}:${hitItem.id}`,
        groupItems,
        altDuplicatePending: e.altKey,
        narrowOnClickItem: inMulti && !e.altKey ? hitItem : undefined,
        hasMoved: false,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
    };

    // 1. Marker / Chapter Track
    if (y >= rows.marker.y && y <= rows.marker.y + rows.marker.h) {
      const hitChapter = findHitChapter(x);
      if (hitChapter) {
        if (!e.shiftKey && multiSelectedRef.current.length <= 1) {
          setPlayheadUs(hitChapter.timeUs);
        }
        startGroupDrag({ kind: 'chapter', id: hitChapter.id });
        return;
      }
    }

    // 2. V2 Overlay Track
    if (y >= rows.overlay.y && y <= rows.overlay.y + rows.overlay.h) {
      const hitOv = (project.manifest.timeline.overlayTrack ?? []).find(
        (o) => clickUs >= o.startUs && clickUs <= o.endUs,
      );
      if (hitOv) {
        const hitItem: SelectedTimelineItem = { kind: 'overlay', id: hitOv.id };
        if (e.shiftKey) {
          toggleShiftSelection(hitItem);
          return;
        }
        const nearStart = Math.abs(x - usToX(hitOv.startUs)) <= 8;
        const nearEnd = Math.abs(x - usToX(hitOv.endUs)) <= 8;
        if (nearStart || nearEnd) {
          applyMultiSelection([hitItem]);
          pushUndoSnapshot();
          dragRef.current = {
            kind: nearStart ? 'trim-start-overlay' : 'trim-end-overlay',
            id: hitOv.id,
            startX: x,
            origStartUs: hitOv.startUs,
            origEndUs: hitOv.endUs,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
          return;
        }
        startGroupDrag(hitItem);
        return;
      }
    }

    // 3. V1 Visual Track (+ Transitions)
    if (y >= rows.visual.y && y <= rows.visual.y + rows.visual.h) {
      const hitTr = project.manifest.timeline.transitions.find(
        (t) => clickUs >= t.startUs && clickUs <= t.startUs + t.durationUs,
      );
      const hitClip = project.manifest.timeline.visualTrack.find(
        (c) => clickUs >= c.startUs && clickUs <= c.endUs,
      );
      if (hitClip) {
        const nearStart = Math.abs(x - usToX(hitClip.startUs)) <= 9;
        const nearEnd = Math.abs(x - usToX(hitClip.endUs)) <= 9;
        if (!nearStart && !nearEnd && hitTr) {
          const trItem: SelectedTimelineItem = { kind: 'transition', id: hitTr.id };
          if (e.shiftKey) {
            toggleShiftSelection(trItem);
            return;
          }
          startGroupDrag(trItem);
          return;
        }
        const clipItem: SelectedTimelineItem = { kind: 'visual', id: hitClip.id };
        if (e.shiftKey) {
          toggleShiftSelection(clipItem);
          return;
        }
        if (nearStart || nearEnd) {
          applyMultiSelection([clipItem]);
          pushUndoSnapshot();
          dragRef.current = {
            kind: nearStart ? 'trim-start-visual' : 'trim-end-visual',
            id: hitClip.id,
            startX: x,
            origStartUs: hitClip.startUs,
            origEndUs: hitClip.endUs,
            origInUs: hitClip.inUs ?? 0,
            altTimeStretch: e.altKey,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
          return;
        }
        startGroupDrag(clipItem);
        return;
      }
      if (hitTr) {
        const trItem: SelectedTimelineItem = { kind: 'transition', id: hitTr.id };
        if (e.shiftKey) {
          toggleShiftSelection(trItem);
          return;
        }
        startGroupDrag(trItem);
        return;
      }
    }

    // 4. Camera Keyframes Track (clickable AND horizontally draggable!)
    if (y >= rows.camera.y && y <= rows.camera.y + rows.camera.h) {
      for (const clip of project.manifest.timeline.visualTrack) {
        if (clip.kind !== '3dgs' || !clip.cameraPath) continue;
        const kfIdx = clip.cameraPath.keyframes.findIndex(
          (k) => Math.abs(usToX(clip.startUs + k.tRelUs) - x) <= 9,
        );
        if (kfIdx >= 0) {
          applyMultiSelection([{ kind: 'visual', id: clip.id }]);
          setSelectedKeyframeIndex(kfIdx);
          const kf = clip.cameraPath.keyframes[kfIdx];
          setPlayheadUs(clip.startUs + kf.tRelUs);
          pushUndoSnapshot();
          dragRef.current = {
            kind: 'move-keyframe',
            id: clip.id,
            kfIdx,
            startX: x,
            origRelUs: kf.tRelUs,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
          return;
        }
      }
    }

    // 5. Interaction Zones Track
    if (y >= rows.interaction.y && y <= rows.interaction.y + rows.interaction.h) {
      const hitZone = project.manifest.timeline.interactionZones.find(
        (z) => clickUs >= z.startUs && clickUs <= z.endUs,
      );
      if (hitZone) {
        const hitItem: SelectedTimelineItem = { kind: 'zone', id: hitZone.id };
        if (e.shiftKey) {
          toggleShiftSelection(hitItem);
          return;
        }
        const nearStart = Math.abs(x - usToX(hitZone.startUs)) <= 8;
        const nearEnd = Math.abs(x - usToX(hitZone.endUs)) <= 8;
        if (nearStart || nearEnd) {
          applyMultiSelection([hitItem]);
          pushUndoSnapshot();
          dragRef.current = {
            kind: nearStart ? 'trim-start-zone' : 'trim-end-zone',
            id: hitZone.id,
            startX: x,
            origStartUs: hitZone.startUs,
            origEndUs: hitZone.endUs,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
          return;
        }
        startGroupDrag(hitItem);
        return;
      }
    }

    // 6. Audio Tracks (A1 Speech / A2 Music / A3 Ambient — movable & trimmable for J-/L-Cuts!)
    const audioRowHit =
      y >= rows.speech.y && y <= rows.speech.y + rows.speech.h
        ? 'speech'
        : y >= rows.music.y && y <= rows.music.y + rows.music.h
          ? 'music'
          : y >= rows.ambient.y && y <= rows.ambient.y + rows.ambient.h
            ? 'ambient'
            : null;
    if (audioRowHit) {
      const hitAudio = project.manifest.timeline.audioTrack.find((ac) => {
        const cat = project.manifest.assets.audio[ac.assetId]?.category ?? 'ambient';
        const matchRow =
          (audioRowHit === 'speech' && cat === 'speech') ||
          (audioRowHit === 'music' && cat === 'music') ||
          (audioRowHit === 'ambient' && cat !== 'speech' && cat !== 'music');
        return matchRow && clickUs >= ac.startUs && clickUs <= ac.endUs;
      });
      if (hitAudio) {
        const hitItem: SelectedTimelineItem = { kind: 'audio', id: hitAudio.id };
        if (e.shiftKey) {
          toggleShiftSelection(hitItem);
          return;
        }
        const nearStart = Math.abs(x - usToX(hitAudio.startUs)) <= 8;
        const nearEnd = Math.abs(x - usToX(hitAudio.endUs)) <= 8;
        if (nearStart || nearEnd) {
          applyMultiSelection([hitItem]);
          pushUndoSnapshot();
          dragRef.current = {
            kind: nearStart ? 'trim-start-audio' : 'trim-end-audio',
            id: hitAudio.id,
            startX: x,
            origStartUs: hitAudio.startUs,
            origEndUs: hitAudio.endUs,
            origInUs: hitAudio.inUs ?? 0,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
          return;
        }
        startGroupDrag(hitItem);
        return;
      }
    }

    // Empty track area: start marquee box selection (single click without drag jumps playhead)
    dragRef.current = {
      kind: 'marquee',
      startX: x,
      startY: y,
      additive: e.shiftKey,
      baseSelection: e.shiftKey ? getEffectiveSelection() : [],
      hasMoved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const drag = dragRef.current;

    if (!drag) {
      const rows = getRowBounds();
      if (x < LABEL_COL_W) {
        setHoverHint('default');
        return;
      }
      if (y >= rows.marker.y && y <= rows.marker.y + rows.marker.h && findHitChapter(x)) {
        setHoverHint('grab');
        return;
      }
      const clickUs = xToUs(x);
      const checkEdges = (startUs: TimeUs, endUs: TimeUs) =>
        Math.abs(x - usToX(startUs)) <= 9 || Math.abs(x - usToX(endUs)) <= 9 ? 'ew-resize' : 'grab';

      if (y >= rows.visual.y && y <= rows.visual.y + rows.visual.h) {
        const c = project.manifest.timeline.visualTrack.find((cl) => clickUs >= cl.startUs && clickUs <= cl.endUs);
        setHoverHint(c ? checkEdges(c.startUs, c.endUs) : 'pointer');
        return;
      }
      if (y >= rows.overlay.y && y <= rows.overlay.y + rows.overlay.h) {
        const o = (project.manifest.timeline.overlayTrack ?? []).find((ov) => clickUs >= ov.startUs && clickUs <= ov.endUs);
        setHoverHint(o ? checkEdges(o.startUs, o.endUs) : 'pointer');
        return;
      }
      if (y >= rows.interaction.y && y <= rows.interaction.y + rows.interaction.h) {
        const z = project.manifest.timeline.interactionZones.find((iz) => clickUs >= iz.startUs && clickUs <= iz.endUs);
        setHoverHint(z ? checkEdges(z.startUs, z.endUs) : 'pointer');
        return;
      }
      if (y >= rows.speech.y) {
        const a = project.manifest.timeline.audioTrack.find((ac) => clickUs >= ac.startUs && clickUs <= ac.endUs);
        setHoverHint(a ? checkEdges(a.startUs, a.endUs) : 'pointer');
        return;
      }
      setHoverHint('pointer');
      return;
    }

    if (drag.kind === 'scrub') {
      setPlayheadUs(xToUs(x));
      return;
    }

    if (drag.kind === 'marquee') {
      const sy = drag.startY ?? y;
      if (!drag.hasMoved && Math.hypot(x - drag.startX, y - sy) < 4) return;
      drag.hasMoved = true;
      const box = {
        x1: Math.min(drag.startX, x),
        y1: Math.min(sy, y),
        x2: Math.max(drag.startX, x),
        y2: Math.max(sy, y),
      };
      setMarqueeBox(box);
      const intersects = (ax1: number, ay1: number, ax2: number, ay2: number) =>
        ax2 >= box.x1 && ax1 <= box.x2 && ay2 >= box.y1 && ay1 <= box.y2;

      const rows = getRowBounds();
      const { manifest } = useProjectStore.getState().project;
      const found: SelectedTimelineItem[] = drag.additive ? [...(drag.baseSelection ?? [])] : [];

      for (const hb of chapterHitboxesRef.current) {
        if (intersects(hb.x1, rows.marker.y + 3, hb.x2, rows.marker.y + rows.marker.h - 3)) {
          found.push({ kind: 'chapter', id: hb.id });
        }
      }
      for (const ov of manifest.timeline.overlayTrack ?? []) {
        const x1 = usToX(ov.startUs);
        const x2 = x1 + Math.max(10, usToX(ov.endUs) - x1);
        if (intersects(x1, rows.overlay.y + 3, x2, rows.overlay.y + rows.overlay.h - 3)) {
          found.push({ kind: 'overlay', id: ov.id });
        }
      }
      for (const clip of manifest.timeline.visualTrack) {
        const x1 = usToX(clip.startUs);
        const x2 = x1 + Math.max(12, usToX(clip.endUs) - x1);
        if (intersects(x1, rows.visual.y + 4, x2, rows.visual.y + rows.visual.h - 4)) {
          found.push({ kind: 'visual', id: clip.id });
        }
      }
      for (const tr of manifest.timeline.transitions) {
        const x1 = usToX(tr.startUs);
        const x2 = x1 + Math.max(10, usToX(tr.startUs + tr.durationUs) - x1);
        if (intersects(x1, rows.visual.y + 4, x2, rows.visual.y + rows.visual.h - 4)) {
          found.push({ kind: 'transition', id: tr.id });
        }
      }
      for (const iz of manifest.timeline.interactionZones) {
        const x1 = usToX(iz.startUs);
        const x2 = x1 + Math.max(10, usToX(iz.endUs) - x1);
        if (intersects(x1, rows.interaction.y + 3, x2, rows.interaction.y + rows.interaction.h - 3)) {
          found.push({ kind: 'zone', id: iz.id });
        }
      }
      for (const ac of manifest.timeline.audioTrack) {
        const cat = manifest.assets.audio[ac.assetId]?.category ?? 'ambient';
        const row = cat === 'speech' ? rows.speech : cat === 'music' ? rows.music : rows.ambient;
        const x1 = usToX(ac.startUs);
        const x2 = x1 + Math.max(10, usToX(ac.endUs) - x1);
        if (intersects(x1, row.y + 3, x2, row.y + row.h - 3)) {
          found.push({ kind: 'audio', id: ac.id });
        }
      }
      applyMultiSelection(found);
      return;
    }

    const deltaUs = snapUsToFps(secToUs((x - drag.startX) / zoom), project.manifest.project.fps);

    if (drag.kind === 'move-group' && drag.groupItems && drag.groupItems.length > 0) {
      if (!drag.hasMoved && Math.abs(x - drag.startX) < 3) return;
      drag.hasMoved = true;

      if (drag.altDuplicatePending) {
        drag.altDuplicatePending = false;
        pushUndoSnapshot();
        const now = Date.now();
        let seq = 0;
        const uid = (prefix: string) => `${prefix}_${now}_${seq++}`;
        const origItems = drag.groupItems;
        const idMap = new Map<string, string>();
        const clonedItems: GroupDragItem[] = [];
        let nextAnchorId = drag.anchorId;

        updateProjectSilent((d) => {
          const clonedVisIds = new Set<string>();
          for (const g of origItems) {
            if (g.kind === 'visual') {
              const orig = d.manifest.timeline.visualTrack.find((c) => c.id === g.id);
              if (!orig) continue;
              const copy = JSON.parse(JSON.stringify(orig)) as typeof orig;
              copy.id = uid(orig.kind === 'video' ? 'clip' : 'seg');
              if (copy.cameraPath?.keyframes) {
                copy.cameraPath.keyframes.forEach((kf) => {
                  kf.id = uid('kf');
                });
              }
              d.manifest.timeline.visualTrack.push(copy);
              idMap.set(orig.id, copy.id);
              clonedVisIds.add(orig.id);
              clonedItems.push({ kind: 'visual', id: copy.id, origStartUs: g.origStartUs, origEndUs: g.origEndUs });
              if (drag.anchorId === `visual:${orig.id}`) nextAnchorId = `visual:${copy.id}`;
            } else if (g.kind === 'audio') {
              const orig = d.manifest.timeline.audioTrack.find((a) => a.id === g.id);
              if (!orig) continue;
              const copy = JSON.parse(JSON.stringify(orig)) as typeof orig;
              copy.id = uid('ac');
              d.manifest.timeline.audioTrack.push(copy);
              idMap.set(orig.id, copy.id);
              clonedItems.push({ kind: 'audio', id: copy.id, origStartUs: g.origStartUs, origEndUs: g.origEndUs });
              if (drag.anchorId === `audio:${orig.id}`) nextAnchorId = `audio:${copy.id}`;
            } else if (g.kind === 'overlay') {
              const orig = d.manifest.timeline.overlayTrack?.find((o) => o.id === g.id);
              if (!orig) continue;
              const copy = JSON.parse(JSON.stringify(orig)) as typeof orig;
              copy.id = uid('ov');
              d.manifest.timeline.overlayTrack = d.manifest.timeline.overlayTrack ?? [];
              d.manifest.timeline.overlayTrack.push(copy);
              idMap.set(orig.id, copy.id);
              clonedItems.push({ kind: 'overlay', id: copy.id, origStartUs: g.origStartUs, origEndUs: g.origEndUs });
              if (drag.anchorId === `overlay:${orig.id}`) nextAnchorId = `overlay:${copy.id}`;
            } else if (g.kind === 'chapter') {
              const orig = d.manifest.timeline.chapters.find((c) => c.id === g.id);
              if (!orig) continue;
              const copy = JSON.parse(JSON.stringify(orig)) as typeof orig;
              copy.id = uid('ch');
              d.manifest.timeline.chapters.push(copy);
              idMap.set(orig.id, copy.id);
              clonedItems.push({ kind: 'chapter', id: copy.id, origStartUs: g.origStartUs });
              if (drag.anchorId === `chapter:${orig.id}`) nextAnchorId = `chapter:${copy.id}`;
            }
          }
          for (const g of origItems) {
            if (g.kind === 'zone') {
              const orig = d.manifest.timeline.interactionZones.find((z) => z.id === g.id);
              if (!orig) continue;
              const copy = JSON.parse(JSON.stringify(orig)) as typeof orig;
              copy.id = uid('iz');
              if (clonedVisIds.has(orig.segmentId)) {
                copy.segmentId = idMap.get(orig.segmentId) ?? orig.segmentId;
              }
              d.manifest.timeline.interactionZones.push(copy);
              clonedItems.push({ kind: 'zone', id: copy.id, origStartUs: g.origStartUs, origEndUs: g.origEndUs });
              if (drag.anchorId === `zone:${orig.id}`) nextAnchorId = `zone:${copy.id}`;
            } else if (g.kind === 'transition') {
              const orig = d.manifest.timeline.transitions.find((t) => t.id === g.id);
              if (!orig) continue;
              const newFrom = idMap.get(orig.fromClipId);
              const newTo = idMap.get(orig.toClipId);
              if (!newFrom || !newTo) continue;
              const copy = JSON.parse(JSON.stringify(orig)) as typeof orig;
              copy.id = uid('tr');
              copy.fromClipId = newFrom;
              copy.toClipId = newTo;
              d.manifest.timeline.transitions.push(copy);
              clonedItems.push({ kind: 'transition', id: copy.id, origStartUs: g.origStartUs, origEndUs: g.origEndUs });
              if (drag.anchorId === `transition:${orig.id}`) nextAnchorId = `transition:${copy.id}`;
            }
          }
        });

        if (clonedItems.length === 0) return;
        drag.groupItems = clonedItems;
        drag.anchorId = nextAnchorId && clonedItems.some((c) => `${c.kind}:${c.id}` === nextAnchorId)
          ? nextAnchorId
          : `${clonedItems[0].kind}:${clonedItems[0].id}`;
        applyMultiSelection(clonedItems.map((c) => ({ kind: c.kind, id: c.id })));
      }

      const fps = project.manifest.project.fps;
      const items = drag.groupItems;
      const excludeIds = new Set(items.map((g) => g.id));
      const anchor = items.find((g) => `${g.kind}:${g.id}` === drag.anchorId) ?? items[0];
      const minOrigStart = Math.min(...items.map((g) => g.origStartUs));

      let snappedAnchorStart: TimeUs;
      let guide: TimeUs | null = null;
      if (anchor.origEndUs !== undefined) {
        const dur = anchor.origEndUs - anchor.origStartUs;
        const res = snapMoveRangeUs(Math.max(0, anchor.origStartUs + deltaUs), dur, excludeIds);
        snappedAnchorStart = res.startUs;
        guide = res.snappedTo;
      } else {
        const res = snapPointUs(Math.max(0, anchor.origStartUs + deltaUs), excludeIds);
        snappedAnchorStart = res.timeUs;
        guide = res.snappedTo;
      }
      const finalDelta = Math.max(-minOrigStart, snapUsToFps(snappedAnchorStart - anchor.origStartUs, fps));
      setSnapGuideUs(guide);

      updateProjectSilent((d) => {
        for (const g of items) {
          const nextStart = Math.max(0, g.origStartUs + finalDelta);
          const dur = g.origEndUs !== undefined ? g.origEndUs - g.origStartUs : 0;
          if (g.kind === 'visual') {
            const c = d.manifest.timeline.visualTrack.find((x) => x.id === g.id);
            if (c) {
              c.startUs = nextStart;
              c.endUs = nextStart + dur;
              d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, c.endUs);
            }
          } else if (g.kind === 'audio') {
            const a = d.manifest.timeline.audioTrack.find((x) => x.id === g.id);
            if (a) {
              a.startUs = nextStart;
              a.endUs = nextStart + dur;
              d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, a.endUs);
            }
          } else if (g.kind === 'overlay') {
            const o = d.manifest.timeline.overlayTrack?.find((x) => x.id === g.id);
            if (o) {
              o.startUs = nextStart;
              o.endUs = nextStart + dur;
              d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, o.endUs);
            }
          } else if (g.kind === 'zone') {
            const z = d.manifest.timeline.interactionZones.find((x) => x.id === g.id);
            if (z) {
              z.startUs = nextStart;
              z.endUs = nextStart + dur;
              d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, z.endUs);
            }
          } else if (g.kind === 'transition') {
            const t = d.manifest.timeline.transitions.find((x) => x.id === g.id);
            if (t) {
              t.startUs = nextStart;
            }
          } else if (g.kind === 'chapter') {
            const ch = d.manifest.timeline.chapters.find((x) => x.id === g.id);
            if (ch) {
              ch.timeUs = Math.max(0, Math.min(d.manifest.project.durationUs, nextStart));
            }
          }
        }
      });
      return;
    }

    if (drag.kind === 'move-chapter' && drag.id && drag.origStartUs !== undefined) {
      const { timeUs: snapped, snappedTo } = snapPointUs(drag.origStartUs + deltaUs, drag.id);
      const newTime = Math.max(0, Math.min(project.manifest.project.durationUs, snapped));
      setSnapGuideUs(snappedTo);
      updateProjectSilent((d) => {
        const ch = d.manifest.timeline.chapters.find((c) => c.id === drag.id);
        if (ch) ch.timeUs = newTime;
      });
      setPlayheadUs(newTime);
      return;
    }

    if (drag.kind === 'move-keyframe' && drag.id && drag.kfIdx !== undefined && drag.origRelUs !== undefined) {
      updateProjectSilent((d) => {
        const clip = d.manifest.timeline.visualTrack.find((c) => c.id === drag.id);
        const kf = clip?.cameraPath?.keyframes[drag.kfIdx!];
        if (clip && kf) {
          const maxRel = Math.max(0, clip.endUs - clip.startUs);
          const { timeUs: snappedAbs, snappedTo } = snapPointUs(clip.startUs + drag.origRelUs! + deltaUs, clip.id);
          setSnapGuideUs(snappedTo);
          kf.tRelUs = Math.max(0, Math.min(maxRel, snappedAbs - clip.startUs));
          setPlayheadUs(clip.startUs + kf.tRelUs);
        }
      });
      return;
    }

    if (drag.origStartUs === undefined || drag.origEndUs === undefined || !drag.id) return;
    const minDur = Math.round(US_PER_SEC / project.manifest.project.fps);

    if (drag.kind === 'move-visual') {
      const dur = drag.origEndUs - drag.origStartUs;
      const { startUs: newStart, snappedTo } = snapMoveRangeUs(Math.max(0, drag.origStartUs + deltaUs), dur, drag.id);
      setSnapGuideUs(snappedTo);
      updateProjectSilent((d) => {
        const clip = d.manifest.timeline.visualTrack.find((c) => c.id === drag.id);
        if (!clip) return;
        clip.startUs = newStart;
        clip.endUs = newStart + dur;
        d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, clip.endUs);
      });
    } else if (drag.kind === 'trim-start-visual') {
      const { timeUs: snapped, snappedTo } = snapPointUs(drag.origStartUs + deltaUs, drag.id);
      const newStart = Math.max(0, Math.min(drag.origEndUs - minDur, snapped));
      setSnapGuideUs(snappedTo);
      const shift = newStart - drag.origStartUs;
      updateProjectSilent((d) => {
        const clip = d.manifest.timeline.visualTrack.find((c) => c.id === drag.id);
        if (!clip) return;
        clip.startUs = newStart;
        if (clip.kind === 'video') clip.inUs = Math.max(0, (drag.origInUs ?? 0) + shift);
      });
    } else if (drag.kind === 'trim-end-visual') {
      const origDur = Math.max(minDur, drag.origEndUs - drag.origStartUs);
      const { timeUs: snapped, snappedTo } = snapPointUs(drag.origEndUs + deltaUs, drag.id);
      const newEnd = Math.max(drag.origStartUs + minDur, snapped);
      setSnapGuideUs(snappedTo);
      const scale = (newEnd - drag.origStartUs) / origDur;
      updateProjectSilent((d) => {
        const clip = d.manifest.timeline.visualTrack.find((c) => c.id === drag.id);
        if (!clip) return;
        clip.endUs = newEnd;
        d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, clip.endUs);
        if (drag.altTimeStretch && clip.cameraPath) {
          for (const kf of clip.cameraPath.keyframes) {
            kf.tRelUs = Math.round(kf.tRelUs * scale);
          }
        }
      });
    } else if (drag.kind === 'move-audio') {
      const dur = drag.origEndUs - drag.origStartUs;
      const { startUs: newStart, snappedTo } = snapMoveRangeUs(Math.max(0, drag.origStartUs + deltaUs), dur, drag.id);
      setSnapGuideUs(snappedTo);
      updateProjectSilent((d) => {
        const ac = d.manifest.timeline.audioTrack.find((a) => a.id === drag.id);
        if (!ac) return;
        ac.startUs = newStart;
        ac.endUs = newStart + dur;
        d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, ac.endUs);
      });
    } else if (drag.kind === 'trim-start-audio') {
      const { timeUs: snapped, snappedTo } = snapPointUs(drag.origStartUs + deltaUs, drag.id);
      const newStart = Math.max(0, Math.min(drag.origEndUs - minDur, snapped));
      setSnapGuideUs(snappedTo);
      const shift = newStart - drag.origStartUs;
      updateProjectSilent((d) => {
        const ac = d.manifest.timeline.audioTrack.find((a) => a.id === drag.id);
        if (!ac) return;
        ac.startUs = newStart;
        ac.inUs = Math.max(0, (drag.origInUs ?? 0) + shift);
      });
    } else if (drag.kind === 'trim-end-audio') {
      const { timeUs: snapped, snappedTo } = snapPointUs(drag.origEndUs + deltaUs, drag.id);
      const newEnd = Math.max(drag.origStartUs + minDur, snapped);
      setSnapGuideUs(snappedTo);
      updateProjectSilent((d) => {
        const ac = d.manifest.timeline.audioTrack.find((a) => a.id === drag.id);
        if (!ac) return;
        ac.endUs = newEnd;
        d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, ac.endUs);
      });
    } else if (drag.kind === 'move-overlay') {
      const dur = drag.origEndUs - drag.origStartUs;
      const { startUs: newStart, snappedTo } = snapMoveRangeUs(Math.max(0, drag.origStartUs + deltaUs), dur, drag.id);
      setSnapGuideUs(snappedTo);
      updateProjectSilent((d) => {
        const ov = d.manifest.timeline.overlayTrack?.find((o) => o.id === drag.id);
        if (ov) {
          ov.startUs = newStart;
          ov.endUs = newStart + dur;
        }
      });
    } else if (drag.kind === 'trim-start-overlay') {
      const { timeUs: snapped, snappedTo } = snapPointUs(drag.origStartUs + deltaUs, drag.id);
      const newStart = Math.max(0, Math.min(drag.origEndUs - minDur, snapped));
      setSnapGuideUs(snappedTo);
      updateProjectSilent((d) => {
        const ov = d.manifest.timeline.overlayTrack?.find((o) => o.id === drag.id);
        if (ov) ov.startUs = newStart;
      });
    } else if (drag.kind === 'trim-end-overlay') {
      const { timeUs: snapped, snappedTo } = snapPointUs(drag.origEndUs + deltaUs, drag.id);
      const newEnd = Math.max(drag.origStartUs + minDur, snapped);
      setSnapGuideUs(snappedTo);
      updateProjectSilent((d) => {
        const ov = d.manifest.timeline.overlayTrack?.find((o) => o.id === drag.id);
        if (ov) ov.endUs = newEnd;
      });
    } else if (drag.kind === 'move-zone') {
      const dur = drag.origEndUs - drag.origStartUs;
      const { startUs: newStart, snappedTo } = snapMoveRangeUs(Math.max(0, drag.origStartUs + deltaUs), dur, drag.id);
      setSnapGuideUs(snappedTo);
      updateProjectSilent((d) => {
        const iz = d.manifest.timeline.interactionZones.find((z) => z.id === drag.id);
        if (iz) {
          iz.startUs = newStart;
          iz.endUs = newStart + dur;
        }
      });
    } else if (drag.kind === 'trim-start-zone') {
      const { timeUs: snapped, snappedTo } = snapPointUs(drag.origStartUs + deltaUs, drag.id);
      const newStart = Math.max(0, Math.min(drag.origEndUs - minDur, snapped));
      setSnapGuideUs(snappedTo);
      updateProjectSilent((d) => {
        const iz = d.manifest.timeline.interactionZones.find((z) => z.id === drag.id);
        if (iz) iz.startUs = newStart;
      });
    } else if (drag.kind === 'trim-end-zone') {
      const { timeUs: snapped, snappedTo } = snapPointUs(drag.origEndUs + deltaUs, drag.id);
      const newEnd = Math.max(drag.origStartUs + minDur, snapped);
      setSnapGuideUs(snappedTo);
      updateProjectSilent((d) => {
        const iz = d.manifest.timeline.interactionZones.find((z) => z.id === drag.id);
        if (iz) iz.endUs = newEnd;
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    setSnapGuideUs(null);
    setMarqueeBox(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (drag?.kind === 'marquee' && !drag.hasMoved) {
      if (!drag.additive) {
        applyMultiSelection([]);
      }
      setPlayheadUs(xToUs(drag.startX));
      return;
    }
    if (drag?.kind === 'move-group') {
      if (!drag.hasMoved && drag.narrowOnClickItem) {
        applyMultiSelection([drag.narrowOnClickItem]);
      }
      if (drag.groupItems?.some((g) => g.kind === 'chapter')) {
        updateProjectSilent((d) => {
          d.manifest.timeline.chapters.sort((a, b) => a.timeUs - b.timeUs);
        });
      }
      return;
    }
    if (drag?.kind === 'move-chapter') {
      updateProjectSilent((d) => {
        d.manifest.timeline.chapters.sort((a, b) => a.timeUs - b.timeUs);
      });
    } else if (drag?.kind === 'move-keyframe' && drag.id) {
      updateProjectSilent((d) => {
        const clip = d.manifest.timeline.visualTrack.find((c) => c.id === drag.id);
        clip?.cameraPath?.keyframes.sort((a, b) => a.tRelUs - b.tRelUs);
      });
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (y >= RULER_H && y <= RULER_H + TRACK_ROWS[0].height) {
      const hitChapter = findHitChapter(x);
      if (hitChapter) {
        setSelectedChapterId(hitChapter.id);
        setPlayheadUs(hitChapter.timeUs);
        window.setTimeout(() => {
          chapterTitleInputRef.current?.focus();
          chapterTitleInputRef.current?.select();
        }, 10);
      }
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#080c15', borderTop: '1px solid #1e293b' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '5px 12px', borderBottom: '1px solid #1e293b', background: '#0d131f', fontSize: 11.5, gap: 6, flexShrink: 0, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
          <button onClick={() => setIsPlaying(!isPlaying)} style={tbBtn(isPlaying)}>
            {isPlaying ? '⏸ Pause' : '▶ Play'}
          </button>
          <button onClick={() => stepFrames(-1)} style={tbBtn(false)} title="1 Frame zurück (←) · Shift+← = 10 Frames">
            ◀
          </button>
          <span style={{ fontFamily: 'monospace', color: '#f8fafc', fontWeight: 700, minWidth: 62, textAlign: 'center' }}>
            {formatTimecode(playheadUs, project.manifest.project.fps)}
          </span>
          <button onClick={() => stepFrames(1)} style={tbBtn(false)} title="1 Frame vor (→) · Shift+→ = 10 Frames">
            ▶
          </button>
          <button onClick={splitClipAtPlayhead} style={tbBtn(false)} title="Clip am Playhead teilen (S)">
            ✂ Teilen
          </button>
          <button onClick={detachAudioFromSelectedVideo} style={tbBtn(false)} title="Video-Tonspur für J-/L-Cuts lösen">
            🔊 Audio lösen
          </button>
          <button onClick={addChapterAtPlayhead} style={tbBtn(false)} title="Kapitel am Playhead setzen">
            ⚑ + Kapitel
          </button>
          <button onClick={addOverlayAtPlayhead} style={tbBtn(false)} title="V2 Text-Overlay am Playhead einfügen">
            T + Overlay
          </button>
          <button onClick={addZoneAtPlayhead} style={tbBtn(false)} title="Interaktionszone (Free Mode) hinzufügen">
            ✦ + Zone
          </button>
          <button onClick={addTransitionBetweenClips} style={tbBtn(Boolean(transitionDraft))} title="Übergang zwischen gewählten Clips anlegen">
            ⇄ + Übergang
          </button>
          <button
            onClick={() => setMagnetEnabled((m) => !m)}
            style={tbBtn(magnetEnabled)}
            title="Magnetisches Einrasten an Clips, Markern & Playhead (N)"
          >
            🧲 Magnet
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#94a3b8' }}>
          {multiSelected.length > 1 && (
            <span
              style={{
                background: 'rgba(56, 189, 248, 0.16)',
                border: '1px solid #38bdf8',
                color: '#bae6fd',
                borderRadius: 999,
                padding: '1px 8px',
                fontSize: 10.5,
                fontWeight: 600,
              }}
            >
              {multiSelected.length} ausgewählt (Alt+Ziehen = Duplizieren)
            </span>
          )}
          <span style={{ fontSize: 10.5 }} title="Shift+Klick / Box = Mehrfachauswahl · Alt+Ziehen = Duplizieren · ←/→ = ±1 Frame · ↑/↓ = Marker · Alt+Trim = Time-Stretch · Alt+Rad / Strg+Rad = Zoom · N = Magnet · Entf = Löschen">
            Shift/Box = Mehrfach · Alt+Ziehen = Duplizieren · Alt+Rad = Zoom · N = Magnet
          </span>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            Zoom
            <input
              type="range"
              min={20}
              max={800}
              value={zoom}
              onChange={(e) => setTimelineZoom(Number(e.target.value))}
              style={{ width: 84 }}
            />
          </label>
        </div>
      </div>

      {transitionHint && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '4px 12px',
            background: '#1e1b18',
            borderBottom: '1px solid #f59e0b',
            fontSize: 11.5,
            color: '#fde68a',
            flexShrink: 0,
          }}
        >
          <span>{transitionHint}</span>
          <button onClick={() => setTransitionHint(null)} style={tbBtn(false)}>
            ✕
          </button>
        </div>
      )}

      {transitionDraft && (() => {
        const sortedClips = [...project.manifest.timeline.visualTrack].sort((a, b) => a.startUs - b.startUs);
        const selStyle: React.CSSProperties = {
          background: '#080c15',
          color: '#f8fafc',
          border: '1px solid #334155',
          borderRadius: 5,
          padding: '2px 6px',
          fontSize: 11,
          maxWidth: 210,
        };
        return (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '5px 12px',
              background: '#131b2e',
              borderBottom: '1px solid #ff6b00',
              fontSize: 11,
              gap: 8,
              flexShrink: 0,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ color: '#ff6b00', fontWeight: 700 }}>⇄ Übergang:</span>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: '#cbd5e1' }}>
                Von
                <select
                  value={transitionDraft.fromClipId}
                  onChange={(e) => {
                    const nextFrom = e.target.value;
                    setTransitionDraft((prev) => {
                      if (!prev) return prev;
                      let nextTo = prev.toClipId;
                      if (nextTo === nextFrom) {
                        nextTo = sortedClips.find((c) => c.id !== nextFrom)?.id ?? '';
                      }
                      const fc = sortedClips.find((c) => c.id === nextFrom);
                      const tc = sortedClips.find((c) => c.id === nextTo);
                      return {
                        ...prev,
                        fromClipId: nextFrom,
                        toClipId: nextTo,
                        type: fc && tc && fc.kind !== tc.kind ? 'match-dissolve' : prev.type,
                      };
                    });
                  }}
                  style={selStyle}
                >
                  {sortedClips.map((c) => (
                    <option key={c.id} value={c.id}>
                      {formatVisualClipLabel(c, project.manifest.assets)}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: '#cbd5e1' }}>
                Nach
                <select
                  value={transitionDraft.toClipId}
                  onChange={(e) => {
                    const nextTo = e.target.value;
                    setTransitionDraft((prev) => {
                      if (!prev) return prev;
                      const fc = sortedClips.find((c) => c.id === prev.fromClipId);
                      const tc = sortedClips.find((c) => c.id === nextTo);
                      return {
                        ...prev,
                        toClipId: nextTo,
                        type: fc && tc && fc.kind !== tc.kind ? 'match-dissolve' : prev.type,
                      };
                    });
                  }}
                  style={selStyle}
                >
                  {sortedClips
                    .filter((c) => c.id !== transitionDraft.fromClipId)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {formatVisualClipLabel(c, project.manifest.assets)}
                      </option>
                    ))}
                </select>
              </label>
              <select
                value={transitionDraft.type}
                onChange={(e) =>
                  setTransitionDraft((prev) =>
                    prev ? { ...prev, type: e.target.value as TransitionType } : prev,
                  )
                }
                style={selStyle}
              >
                <option value="match-dissolve">Match-Dissolve (2D ↔ 3D)</option>
                <option value="crossfade">Crossfade</option>
                <option value="fade-black">Fade über Schwarz</option>
                <option value="cut">Harter Schnitt</option>
              </select>
              <select
                value={transitionDraft.effect}
                onChange={(e) =>
                  setTransitionDraft((prev) =>
                    prev ? { ...prev, effect: e.target.value as SplatTransitionEffect } : prev,
                  )
                }
                title="3D-Partikeleffekt für den Übergang"
                style={selStyle}
              >
                {SPLAT_TRANSITION_EFFECT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <select
                value={transitionDraft.anchor}
                onChange={(e) =>
                  setTransitionDraft((prev) =>
                    prev ? { ...prev, anchor: e.target.value as 'clip' | 'playhead' } : prev,
                  )
                }
                style={selStyle}
              >
                <option value="clip">Clip-Grenze</option>
                <option value="playhead">Am Playhead</option>
              </select>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: '#cbd5e1' }}>
                {(() => {
                  const fps = project.manifest.project.fps;
                  const stepSec = Number((1 / fps).toFixed(4));
                  const durUs = snapDurationUsToFps(secToUs(transitionDraft.durationSec), fps, 1);
                  const frames = usToFrames(durUs, fps);
                  const dec = fps === 25 || fps === 50 ? 2 : 3;
                  return (
                    <>
                      Dauer (s) <span style={{ color: '#64748b', fontFamily: 'monospace' }}>({frames}f)</span>
                      <input
                        type="number"
                        step={stepSec}
                        min={stepSec}
                        value={Number(usToSec(durUs).toFixed(dec))}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setTransitionDraft((prev) =>
                            prev && Number.isFinite(v)
                              ? { ...prev, durationSec: usToSec(snapDurationUsToFps(secToUs(v), fps, 1)) }
                              : prev,
                          );
                        }}
                        style={{ ...selStyle, width: 60 }}
                      />
                    </>
                  );
                })()}
              </label>
              <label
                style={{ display: 'flex', alignItems: 'center', gap: 4, color: '#cbd5e1', cursor: 'pointer' }}
                title="Verlängert den Von-Clip bei Bedarf, damit beide Clips während der Blende aktiv sind"
              >
                <input
                  type="checkbox"
                  checked={transitionDraft.autoOverlap}
                  onChange={(e) =>
                    setTransitionDraft((prev) =>
                      prev ? { ...prev, autoOverlap: e.target.checked } : prev,
                    )
                  }
                />
                Clips überlappen
              </label>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                onClick={confirmCreateTransition}
                style={{ ...tbBtn(true), fontWeight: 700 }}
              >
                ✓ Anlegen
              </button>
              <button onClick={() => setTransitionDraft(null)} style={tbBtn(false)}>
                ✕
              </button>
            </div>
          </div>
        );
      })()}

      {selectedChapter && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '4px 12px',
            background: '#131b2e',
            borderBottom: '1px solid #243047',
            fontSize: 11.5,
            gap: 8,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ color: '#ff6b00', fontWeight: 700 }}>⚑ Kapitel:</span>
            <input
              ref={chapterTitleInputRef}
              value={selectedChapter.title}
              onChange={(e) =>
                commitProject((d) => {
                  const ch = d.manifest.timeline.chapters.find((c) => c.id === selectedChapter.id);
                  if (ch) ch.title = e.target.value;
                })
              }
              style={{
                background: '#080c15',
                color: '#f8fafc',
                border: '1px solid #334155',
                borderRadius: 5,
                padding: '2px 8px',
                fontSize: 11.5,
                width: 190,
              }}
            />
            <span style={{ fontFamily: 'monospace', color: '#94a3b8' }}>
              @ {formatTimecode(selectedChapter.timeUs, project.manifest.project.fps)}
            </span>
            <button
              onClick={() =>
                commitProject((d) => {
                  const ch = d.manifest.timeline.chapters.find((c) => c.id === selectedChapter.id);
                  if (ch) ch.is3D = !ch.is3D;
                })
              }
              style={tbBtn(selectedChapter.is3D)}
            >
              {selectedChapter.is3D ? '3D-Kapitel' : '2D-Kapitel'}
            </button>
            <button
              onClick={() =>
                commitProject((d) => {
                  const ch = d.manifest.timeline.chapters.find((c) => c.id === selectedChapter.id);
                  if (ch) ch.timeUs = playheadUs;
                  d.manifest.timeline.chapters.sort((a, b) => a.timeUs - b.timeUs);
                })
              }
              style={tbBtn(false)}
            >
              ↦ Auf Playhead
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              onClick={() => deleteChapter(selectedChapter.id)}
              style={{ ...tbBtn(false), background: '#7f1d1d', borderColor: '#dc2626' }}
            >
              🗑 Löschen
            </button>
            <button onClick={() => setSelectedChapterId(null)} style={tbBtn(false)}>
              ✕
            </button>
          </div>
        </div>
      )}

      <div ref={wrapRef} style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        <canvas
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onDoubleClick={handleDoubleClick}
          style={{ display: 'block', cursor: hoverHint }}
        />
      </div>
    </div>
  );
};

function tbBtn(active: boolean): React.CSSProperties {
  return {
    background: active ? '#ff6b00' : '#162033',
    color: '#f8fafc',
    border: '1px solid #29364f',
    borderRadius: 5,
    padding: '3px 8px',
    fontSize: 11,
    fontWeight: 600,
    cursor: 'pointer',
  };
}
