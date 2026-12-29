import React, { useRef, useState } from 'react';
import {
  DEFAULT_COLOR_MATCH,
  IDENTITY_MAT4,
  eulerDegToQuat,
  inspectPlyBlobHeader,
  isImageAssetMime,
  normalizePlyForSpark,
  parseWebVtt,
  secToUs,
  snapDurationUsToFps,
  snapUsToFps,
  type AudioCategory,
} from '@splatstage/core';
import { useProjectStore } from '../store/projectStore';
import { MediaPreviewModal, type MediaPreviewTarget } from './MediaPreviewModal';

function formatBytesMb(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const MediaPool: React.FC = () => {
  const project = useProjectStore((s) => s.project);
  const assetRegistry = useProjectStore((s) => s.assetRegistry);
  const commitProject = useProjectStore((s) => s.commitProject);
  const registerAsset = useProjectStore((s) => s.registerAsset);
  const unregisterAsset = useProjectStore((s) => s.unregisterAsset);
  const hasAsset = useProjectStore((s) => s.hasAsset);
  const playheadUs = useProjectStore((s) => s.playheadUs);
  const setSelectedClipId = useProjectStore((s) => s.setSelectedClipId);
  const setSelection = useProjectStore((s) => s.setSelection);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const relinkInputRef = useRef<HTMLInputElement>(null);
  const relinkTargetRef = useRef<{ kind: 'splat' | 'video' | 'audio'; id: string } | null>(null);
  const [audioCat, setAudioCat] = useState<AudioCategory>('speech');
  const [importNote, setImportNote] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [previewTarget, setPreviewTarget] = useState<MediaPreviewTarget | null>(null);

  const prepareAndRegisterSplat = async (file: File, splatId: string) => {
    const lower = file.name.toLowerCase();
    let ext = lower.split('.').pop() as 'spz' | 'ply' | 'splat' | 'ksplat' | 'sog' | 'rad';
    let fileToLoad = file;
    let splatCount = 400_000;
    let shDegree: 0 | 1 | 2 | 3 = 0;

    if (ext === 'ply') {
      const info = await inspectPlyBlobHeader(file);
      if (info.fatalError) {
        throw new Error(info.fatalError);
      }
      if (info.detectedFormat === 'spz') {
        ext = 'spz';
      } else {
        if (info.vertexCount) splatCount = info.vertexCount;
        shDegree = info.fRestCount >= 45 ? 3 : info.fRestCount >= 24 ? 2 : info.fRestCount >= 9 ? 1 : 0;
        if (info.needsNormalization) {
          setImportNote({ kind: 'info', text: `Optimiere "${file.name}" für Viewer: 0%…` });
          let lastPct = -1;
          const norm = await normalizePlyForSpark(file, info, {
            onProgress: (p) => {
              if (p.percent === lastPct || (p.percent < 100 && p.percent % 5 !== 0)) return;
              lastPct = p.percent;
              setImportNote({ kind: 'info', text: `Optimiere "${file.name}" für Viewer: ${p.percent}%…` });
            },
          });
          fileToLoad = new File([norm.blob], file.name, { type: 'application/octet-stream' });
          splatCount = norm.vertexCount;
          shDegree = norm.shDegree;
        }
      }
    }

    const url = URL.createObjectURL(fileToLoad);
    const logicalPath = `splats/${splatId}/${file.name}`;
    registerAsset(logicalPath, { logicalPath, name: file.name, url, file: fileToLoad });
    setImportNote(null);
    return {
      logicalPath,
      ext,
      splatCount,
      shDegree,
      byteLength: fileToLoad.size,
    };
  };

  const prepareAndRegisterVideo = async (file: File) => {
    const lower = file.name.toLowerCase();
    const url = URL.createObjectURL(file);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const logicalPath = `video/${file.name}`;
    registerAsset(logicalPath, { logicalPath, name: file.name, url, bytes, file });
    const vid = document.createElement('video');
    vid.src = url;
    await new Promise<void>((res) => {
      vid.onloadedmetadata = () => res();
      vid.onerror = () => res();
    });
    return {
      logicalPath,
      mime: (lower.endsWith('.webm') ? 'video/webm' : 'video/mp4') as 'video/mp4' | 'video/webm',
      durUs: snapDurationUsToFps(
        secToUs(Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 10),
        project.manifest.project.fps,
        1,
      ),
      width: vid.videoWidth || 1920,
      height: vid.videoHeight || 1080,
    };
  };

  const prepareAndRegisterImage = async (file: File) => {
    const lower = file.name.toLowerCase();
    const url = URL.createObjectURL(file);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const logicalPath = `video/${file.name}`;
    registerAsset(logicalPath, { logicalPath, name: file.name, url, bytes, file });
    const img = new Image();
    img.src = url;
    await new Promise<void>((res) => {
      img.onload = () => res();
      img.onerror = () => res();
    });
    const mime = (
      lower.endsWith('.png')
        ? 'image/png'
        : lower.endsWith('.webp')
          ? 'image/webp'
          : 'image/jpeg'
    ) as 'image/jpeg' | 'image/png' | 'image/webp';
    return {
      logicalPath,
      mime,
      durUs: snapDurationUsToFps(secToUs(5), project.manifest.project.fps, 1),
      width: img.naturalWidth || 1920,
      height: img.naturalHeight || 1080,
    };
  };

  const prepareAndRegisterAudio = async (file: File) => {
    const lower = file.name.toLowerCase();
    const url = URL.createObjectURL(file);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const logicalPath = `audio/${file.name}`;
    registerAsset(logicalPath, { logicalPath, name: file.name, url, bytes, file });
    const aud = new Audio(url);
    await new Promise<void>((res) => {
      aud.onloadedmetadata = () => res();
      aud.onerror = () => res();
    });
    return {
      logicalPath,
      mime: (lower.endsWith('.wav') ? 'audio/wav' : lower.endsWith('.mp3') ? 'audio/mpeg' : 'audio/mp4') as
        | 'audio/wav'
        | 'audio/mpeg'
        | 'audio/mp4',
      durUs: snapDurationUsToFps(
        secToUs(Number.isFinite(aud.duration) && aud.duration > 0 ? aud.duration : 15),
        project.manifest.project.fps,
        1,
      ),
    };
  };

  const handleFiles = async (files: FileList | null) => {
    if (!files) return;
    for (const file of Array.from(files)) {
      const lower = file.name.toLowerCase();

      if (/\.(spz|ply|splat|ksplat|sog|rad)$/.test(lower)) {
        const id = `splat_${Date.now()}_${Math.floor(Math.random() * 999)}`;
        try {
          const res = await prepareAndRegisterSplat(file, id);
          commitProject((d) => {
            d.manifest.assets.splats[id] = {
              id,
              name: file.name,
              format: res.ext,
              alignmentMatrix4x4: [...IDENTITY_MAT4],
              lods: {
                lite: {
                  src: res.logicalPath,
                  splatCount: res.splatCount,
                  shDegree: res.shDegree,
                  byteLength: res.byteLength,
                },
              },
              variants: ['default'],
              minimapWorldRect: { minX: -6, minZ: -6, maxX: 6, maxZ: 6 },
              heightSliceY: 2.2,
            };
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setImportNote({ kind: 'error', text: `"${file.name}": ${msg}` });
          continue;
        }
      } else if (/\.(mp4|mov|webm)$/.test(lower)) {
        const id = `vid_${Date.now()}_${Math.floor(Math.random() * 999)}`;
        const res = await prepareAndRegisterVideo(file);
        commitProject((d) => {
          d.manifest.assets.videos[id] = {
            id,
            name: file.name,
            src: res.logicalPath,
            mime: res.mime,
            durationUs: res.durUs,
            width: res.width,
            height: res.height,
            fps: 25,
            hasAudio: true,
            undistorted: true,
          };
        });
      } else if (/\.(jpg|jpeg|png|webp)$/.test(lower)) {
        const id = `img_${Date.now()}_${Math.floor(Math.random() * 999)}`;
        const res = await prepareAndRegisterImage(file);
        commitProject((d) => {
          d.manifest.assets.videos[id] = {
            id,
            name: file.name,
            src: res.logicalPath,
            mime: res.mime,
            durationUs: res.durUs,
            width: res.width,
            height: res.height,
            fps: 25,
            hasAudio: false,
            undistorted: true,
          };
        });
      } else if (/\.(m4a|mp3|wav|aac)$/.test(lower)) {
        const id = `aud_${Date.now()}_${Math.floor(Math.random() * 999)}`;
        const res = await prepareAndRegisterAudio(file);
        commitProject((d) => {
          d.manifest.assets.audio[id] = {
            id,
            name: file.name,
            src: res.logicalPath,
            mime: res.mime,
            category: audioCat,
            durationUs: res.durUs,
            loudnessLufs: -16,
            duckingDbUnderSpeech: audioCat === 'music' ? -12 : undefined,
            loopRangeUs: audioCat !== 'speech' ? [0, res.durUs] : undefined,
          };
        });
      } else if (lower.endsWith('.vtt')) {
        const url = URL.createObjectURL(file);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const text = new TextDecoder('utf-8').decode(bytes);
        const logicalPath = `subtitles/${file.name}`;
        registerAsset(logicalPath, { logicalPath, name: file.name, url, bytes, file });
        const cues = parseWebVtt(text);
        commitProject((d) => {
          d.manifest.assets.subtitles = d.manifest.assets.subtitles ?? {};
          d.manifest.assets.subtitles.de = {
            language: 'de',
            label: 'Deutsch',
            src: logicalPath,
            cues,
          };
        });
      }
    }
  };

  const addClipToTimeline = (kind: 'video' | '3dgs' | 'audio', assetId: string) => {
    commitProject((d) => {
      const fps = d.manifest.project.fps;
      const startUs = snapUsToFps(playheadUs, fps);
      if (kind === 'video') {
        const asset = d.manifest.assets.videos[assetId];
        if (!asset) return;
        const durUs = snapDurationUsToFps(asset.durationUs, fps, 1);
        const id = `clip_${Date.now()}`;
        d.manifest.timeline.visualTrack.push({
          id,
          kind: 'video',
          assetId,
          startUs,
          endUs: startUs + durUs,
        });
        d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, startUs + durUs);
        setSelectedClipId(id);
      } else if (kind === '3dgs') {
        const id = `seg_${Date.now()}`;
        const durUs = snapDurationUsToFps(secToUs(12), fps, 1);
        d.manifest.timeline.visualTrack.push({
          id,
          kind: '3dgs',
          assetId,
          variant: 'default',
          startUs,
          endUs: startUs + durUs,
          colorMatch: { ...DEFAULT_COLOR_MATCH },
          cameraPath: {
            positionInterpolation: 'catmull-rom-centripetal',
            rotationInterpolation: 'squad',
            constantSpeed: true,
            keyframes: [
              {
                id: `kf_${Date.now()}_0`,
                tRelUs: 0,
                pos: [0, 1.6, 3.5],
                rotQuat: eulerDegToQuat(0, 0, 0),
                fovVerticalDeg: 45,
                sensorWidthMm: 36,
                focalMm: 24,
              },
              {
                id: `kf_${Date.now()}_1`,
                tRelUs: snapUsToFps(secToUs(8), fps),
                pos: [1.5, 1.6, 1.0],
                rotQuat: eulerDegToQuat(-25, 0, 0),
                fovVerticalDeg: 45,
                sensorWidthMm: 36,
                focalMm: 24,
              },
            ],
          },
        });
        let wa = d.manifest.spatialInteraction.walkableAreas.find((w) => w.splatId === assetId);
        if (!wa) {
          wa = {
            id: `wa_${Date.now()}`,
            splatId: assetId,
            defaultEyeHeightM: 1.6,
            minHeightM: 1.1,
            maxHeightM: 2.3,
            pitchLimitDeg: [-55, 50],
            outerPolygonXZ: [[-4, -4], [4, -4], [4, 4], [-4, 4]],
            holesXZ: [],
          };
          d.manifest.spatialInteraction.walkableAreas.push(wa);
        }
        d.manifest.timeline.interactionZones.push({
          id: `iz_${Date.now()}`,
          segmentId: id,
          startUs,
          endUs: startUs + durUs,
          freeModeAllowed: true,
          clockBehavior: 'pause',
          navigationMode: 'walk',
          autoReturnAfterInactivityUs: snapUsToFps(secToUs(15), fps),
          walkableAreaId: wa.id,
        });
        d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, startUs + durUs);
        setSelectedClipId(id);
      } else {
        const aud = d.manifest.assets.audio[assetId];
        if (!aud) return;
        const durUs = snapDurationUsToFps(aud.durationUs, fps, 1);
        d.manifest.timeline.audioTrack.push({
          id: `ac_${Date.now()}`,
          assetId,
          startUs,
          endUs: startUs + durUs,
        });
        d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, startUs + durUs);
      }
    });
  };

  const triggerRelink = (kind: 'splat' | 'video' | 'audio', id: string) => {
    relinkTargetRef.current = { kind, id };
    relinkInputRef.current?.click();
  };

  const handleRelinkFile = async (file: File | undefined) => {
    const target = relinkTargetRef.current;
    relinkTargetRef.current = null;
    if (!file || !target) return;
    try {
      if (target.kind === 'splat') {
        const res = await prepareAndRegisterSplat(file, target.id);
        commitProject((d) => {
          const s = d.manifest.assets.splats[target.id];
          if (!s) return;
          s.name = file.name;
          s.format = res.ext;
          s.lods.lite.src = res.logicalPath;
          s.lods.lite.splatCount = res.splatCount;
          s.lods.lite.shDegree = res.shDegree;
          s.lods.lite.byteLength = res.byteLength;
        });
      } else if (target.kind === 'video') {
        const isImg = /\.(jpg|jpeg|png|webp)$/.test(file.name.toLowerCase());
        const res = isImg ? await prepareAndRegisterImage(file) : await prepareAndRegisterVideo(file);
        commitProject((d) => {
          const v = d.manifest.assets.videos[target.id];
          if (!v) return;
          v.name = file.name;
          v.src = res.logicalPath;
          v.mime = res.mime;
          v.durationUs = res.durUs;
          v.width = res.width;
          v.height = res.height;
          if (isImg) v.hasAudio = false;
        });
      } else {
        const res = await prepareAndRegisterAudio(file);
        commitProject((d) => {
          const a = d.manifest.assets.audio[target.id];
          if (!a) return;
          a.name = file.name;
          a.src = res.logicalPath;
          a.mime = res.mime;
          a.durationUs = res.durUs;
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setImportNote({ kind: 'error', text: `Verknüpfen fehlgeschlagen ("${file.name}"): ${msg}` });
    }
  };

  const deleteAsset = (target: MediaPreviewTarget) => {
    const state = useProjectStore.getState();
    const { assets, timeline, spatialInteraction } = state.project.manifest;

    let label = '';
    let srcToRelease = '';
    let usedClipCount = 0;

    if (target.kind === 'splat') {
      const s = assets.splats[target.id];
      if (!s) return;
      label = s.name ?? s.id;
      srcToRelease = s.lods.lite.src;
      usedClipCount = timeline.visualTrack.filter(
        (c) => c.kind === '3dgs' && c.assetId === target.id,
      ).length;
    } else if (target.kind === 'video') {
      const v = assets.videos[target.id];
      if (!v) return;
      label = v.name ?? v.id;
      srcToRelease = v.src;
      usedClipCount = timeline.visualTrack.filter(
        (c) => c.kind === 'video' && c.assetId === target.id,
      ).length;
    } else if (target.kind === 'audio') {
      const a = assets.audio[target.id];
      if (!a) return;
      label = a.name ?? a.id;
      srcToRelease = a.src;
      usedClipCount = timeline.audioTrack.filter((c) => c.assetId === target.id).length;
    } else if (target.kind === 'subtitle') {
      const sub = assets.subtitles?.[target.language];
      if (!sub) return;
      label = sub.label;
      srcToRelease = sub.src;
    }

    if (usedClipCount > 0) {
      const ok = window.confirm(
        `"${label}" wird in ${usedClipCount} Timeline-Clip${usedClipCount === 1 ? '' : 's'} verwendet. Wirklich löschen (inkl. zugehöriger Clips und Übergänge)?`,
      );
      if (!ok) return;
    }

    commitProject((d) => {
      const m = d.manifest;
      if (target.kind === 'splat') {
        const removedIds = new Set(
          m.timeline.visualTrack
            .filter((c) => c.kind === '3dgs' && c.assetId === target.id)
            .map((c) => c.id),
        );
        m.timeline.visualTrack = m.timeline.visualTrack.filter((c) => !removedIds.has(c.id));
        m.timeline.transitions = m.timeline.transitions.filter(
          (t) => !removedIds.has(t.fromClipId) && !removedIds.has(t.toClipId),
        );
        m.timeline.interactionZones = m.timeline.interactionZones.filter(
          (z) => !removedIds.has(z.segmentId),
        );
        m.spatialInteraction.walkableAreas = m.spatialInteraction.walkableAreas.filter(
          (w) => w.splatId !== target.id,
        );
        delete m.assets.splats[target.id];
      } else if (target.kind === 'video') {
        const removedIds = new Set(
          m.timeline.visualTrack
            .filter((c) => c.kind === 'video' && c.assetId === target.id)
            .map((c) => c.id),
        );
        m.timeline.visualTrack = m.timeline.visualTrack.filter((c) => !removedIds.has(c.id));
        m.timeline.transitions = m.timeline.transitions.filter(
          (t) => !removedIds.has(t.fromClipId) && !removedIds.has(t.toClipId),
        );
        delete m.assets.videos[target.id];
      } else if (target.kind === 'audio') {
        m.timeline.audioTrack = m.timeline.audioTrack.filter((a) => a.assetId !== target.id);
        delete m.assets.audio[target.id];
      } else if (target.kind === 'subtitle' && m.assets.subtitles) {
        delete m.assets.subtitles[target.language];
      }
      // Keep selection clean if removed clip was selected
      if (state.selectedClipId) {
        const stillExists = m.timeline.visualTrack.some((c) => c.id === state.selectedClipId);
        if (!stillExists) {
          setSelectedClipId(null);
        }
      }
      if (state.selection?.kind === 'transition') {
        const stillExists = m.timeline.transitions.some((t) => t.id === state.selection?.id);
        if (!stillExists) setSelection(null);
      } else if (state.selection?.kind === 'audio') {
        const stillExists = m.timeline.audioTrack.some((a) => a.id === state.selection?.id);
        if (!stillExists) setSelection(null);
      } else if (state.selection?.kind === 'zone') {
        const stillExists = m.timeline.interactionZones.some((z) => z.id === state.selection?.id);
        if (!stillExists) setSelection(null);
      }
    });

    if (srcToRelease) {
      const after = useProjectStore.getState().project.manifest.assets;
      const stillReferenced =
        Object.values(after.splats).some((s) => s.lods.lite.src === srcToRelease) ||
        Object.values(after.videos).some((v) => v.src === srcToRelease) ||
        Object.values(after.audio).some((a) => a.src === srcToRelease) ||
        Object.values(after.subtitles ?? {}).some((sub) => sub.src === srcToRelease);
      if (!stillReferenced) {
        unregisterAsset(srcToRelease);
      }
    }

    if (
      previewTarget &&
      previewTarget.kind === target.kind &&
      ((target.kind === 'subtitle' && previewTarget.kind === 'subtitle' && previewTarget.language === target.language) ||
        (target.kind !== 'subtitle' && previewTarget.kind !== 'subtitle' && previewTarget.id === target.id))
    ) {
      setPreviewTarget(null);
    }

    void spatialInteraction;
  };

  const { assets } = project.manifest;
  const estTotalBytes =
    Object.values(assetRegistry).reduce(
      (acc, r) => acc + (r.bytes?.byteLength ?? r.file?.size ?? r.byteLength ?? 0),
      0,
    ) +
    Object.values(assets.splats).reduce(
      (acc, s) =>
        acc +
        (assetRegistry[s.lods.lite.src]
          ? 0
          : s.lods.lite.byteLength ?? 0),
      0,
    );

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        background: '#0b101b',
        borderRight: '1px solid #1e293b',
        padding: 10,
        gap: 10,
        overflowY: 'auto',
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        void handleFiles(e.dataTransfer.files);
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: '0.04em', color: '#94a3b8' }}>
          MEDIEN-POOL
        </span>
        <button
          onClick={() => fileInputRef.current?.click()}
          style={{
            background: '#ff6b00',
            border: 'none',
            color: '#fff',
            borderRadius: 6,
            padding: '4px 10px',
            fontSize: 11.5,
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          + Import
        </button>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".spz,.ply,.splat,.ksplat,.sog,.rad,.mp4,.mov,.webm,.jpg,.jpeg,.png,.webp,.m4a,.mp3,.wav,.aac,.vtt"
        style={{ display: 'none' }}
        onChange={(e) => {
          void handleFiles(e.target.files);
          e.currentTarget.value = '';
        }}
      />
      <input
        ref={relinkInputRef}
        type="file"
        accept=".spz,.ply,.splat,.ksplat,.sog,.rad,.mp4,.mov,.webm,.jpg,.jpeg,.png,.webp,.m4a,.mp3,.wav,.aac"
        style={{ display: 'none' }}
        onChange={(e) => {
          void handleRelinkFile(e.target.files?.[0]);
          e.currentTarget.value = '';
        }}
      />

      {importNote && (
        <div
          style={{
            padding: '5px 8px',
            borderRadius: 6,
            fontSize: 10.5,
            background: importNote.kind === 'error' ? 'rgba(239,68,68,0.18)' : 'rgba(59,130,246,0.16)',
            border: `1px solid ${importNote.kind === 'error' ? '#ef4444' : '#3b82f6'}`,
            color: '#f1f5f9',
          }}
        >
          {importNote.text}
        </div>
      )}

      <div style={{ fontSize: 10.5, color: '#94a3b8', background: '#111827', border: '1px solid #1e293b', borderRadius: 6, padding: '5px 8px', display: 'flex', justifyContent: 'space-between' }}>
        <span>Geschätzte .spv-Größe:</span>
        <strong style={{ color: '#e2e8f0' }}>{formatBytesMb(estTotalBytes)}</strong>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#94a3b8' }}>
        <span>Audio-Rolle:</span>
        <select
          value={audioCat}
          onChange={(e) => setAudioCat(e.target.value as AudioCategory)}
          style={{
            background: '#131b2e',
            color: '#f8fafc',
            border: '1px solid #243047',
            borderRadius: 5,
            padding: '2px 6px',
            fontSize: 11,
            flex: 1,
          }}
        >
          <option value="speech">Sprache (pausiert)</option>
          <option value="music">Musik (loopt + Ducking)</option>
          <option value="ambient">Atmo (loopt)</option>
          <option value="sfx">SFX (einmalig)</option>
        </select>
      </div>

      <div style={{ fontSize: 11, color: '#64748b', border: '1px dashed #243047', borderRadius: 8, padding: 8, textAlign: 'center' }}>
        Splats (.spz/.ply/.sog/.rad), Video, Bilder, Audio oder .vtt hierher ziehen
      </div>

      <Section title="3DGS-Scans">
        {Object.values(assets.splats).map((s) => {
          const byteLen =
            assetRegistry[s.lods.lite.src]?.bytes?.byteLength ??
            assetRegistry[s.lods.lite.src]?.file?.size ??
            assetRegistry[s.lods.lite.src]?.byteLength ??
            s.lods.lite.byteLength;
          const offline = !hasAsset(s.lods.lite.src);
          return (
            <AssetRow
              key={s.id}
              label={s.name ?? s.id}
              meta={`${s.format.toUpperCase()} · ~${Math.round(s.lods.lite.splatCount / 1000)}k · ${formatBytesMb(byteLen)}`}
              badgeColor="#22c55e"
              isOffline={offline}
              onPreview={() => setPreviewTarget({ kind: 'splat', id: s.id })}
              onRelink={() => triggerRelink('splat', s.id)}
              onDelete={() => deleteAsset({ kind: 'splat', id: s.id })}
              onAdd={() => addClipToTimeline('3dgs', s.id)}
            />
          );
        })}
      </Section>

      <Section title="2D-Videos & Bilder">
        {Object.values(assets.videos).map((v) => {
          const byteLen =
            assetRegistry[v.src]?.bytes?.byteLength ??
            assetRegistry[v.src]?.file?.size ??
            assetRegistry[v.src]?.byteLength;
          const offline = !hasAsset(v.src);
          const isImg = isImageAssetMime(v.mime);
          return (
            <AssetRow
              key={v.id}
              label={v.name ?? v.id}
              meta={
                isImg
                  ? `Bild · ${v.width}×${v.height} · ${formatBytesMb(byteLen)}`
                  : `${v.width}×${v.height} · ${(v.durationUs / 1_000_000).toFixed(1)}s · ${formatBytesMb(byteLen)}`
              }
              badgeColor={isImg ? '#06b6d4' : '#3b82f6'}
              isOffline={offline}
              onPreview={() => setPreviewTarget({ kind: 'video', id: v.id })}
              onRelink={() => triggerRelink('video', v.id)}
              onDelete={() => deleteAsset({ kind: 'video', id: v.id })}
              onAdd={() => addClipToTimeline('video', v.id)}
            />
          );
        })}
      </Section>

      <Section title="Audio-Spuren">
        {Object.values(assets.audio).map((a) => {
          const offline = !hasAsset(a.src);
          return (
            <AssetRow
              key={a.id}
              label={a.name ?? a.id}
              meta={`${a.category} · ${(a.durationUs / 1_000_000).toFixed(1)}s`}
              badgeColor="#a855f7"
              isOffline={offline}
              onPreview={() => setPreviewTarget({ kind: 'audio', id: a.id })}
              onRelink={() => triggerRelink('audio', a.id)}
              onDelete={() => deleteAsset({ kind: 'audio', id: a.id })}
              onAdd={() => addClipToTimeline('audio', a.id)}
            />
          );
        })}
      </Section>

      {assets.subtitles && Object.keys(assets.subtitles).length > 0 && (
        <Section title="Untertitel (WebVTT)">
          {Object.values(assets.subtitles).map((sub) => (
            <div
              key={sub.language}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                background: '#131b2e',
                border: '1px solid #1e293b',
                borderRadius: 7,
                padding: '5px 8px',
                fontSize: 11,
                color: '#cbd5e1',
              }}
            >
              <span
                onClick={() => setPreviewTarget({ kind: 'subtitle', language: sub.language })}
                title="Untertitel-Vorschau öffnen"
                style={{ cursor: 'pointer', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
              >
                💬 {sub.label} ({sub.cues?.length ?? 0} Zeilen)
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                <button
                  onClick={() => setPreviewTarget({ kind: 'subtitle', language: sub.language })}
                  title="Vorschau"
                  style={rowIconBtn()}
                >
                  👁
                </button>
                <button
                  onClick={() => deleteAsset({ kind: 'subtitle', language: sub.language })}
                  title="Untertitel löschen"
                  style={rowIconBtn('danger')}
                >
                  🗑
                </button>
              </div>
            </div>
          ))}
        </Section>
      )}

      {previewTarget && (
        <MediaPreviewModal
          target={previewTarget}
          onClose={() => setPreviewTarget(null)}
          onAddToTimeline={
            previewTarget.kind === 'subtitle'
              ? undefined
              : () => {
                  const kind = previewTarget.kind === 'splat' ? '3dgs' : previewTarget.kind;
                  addClipToTimeline(kind, previewTarget.id);
                }
          }
          onRelink={
            previewTarget.kind === 'subtitle'
              ? undefined
              : () => triggerRelink(previewTarget.kind, previewTarget.id)
          }
          onDelete={() => deleteAsset(previewTarget)}
        />
      )}
    </div>
  );
};

function rowIconBtn(variant: 'neutral' | 'warn' | 'danger' = 'neutral'): React.CSSProperties {
  if (variant === 'warn') {
    return {
      background: '#b45309',
      color: '#f8fafc',
      border: '1px solid #f59e0b',
      borderRadius: 5,
      padding: '3px 5px',
      fontSize: 10.5,
      cursor: 'pointer',
    };
  }
  if (variant === 'danger') {
    return {
      background: '#1e293b',
      color: '#fca5a5',
      border: '1px solid #334155',
      borderRadius: 5,
      padding: '3px 5px',
      fontSize: 10.5,
      cursor: 'pointer',
    };
  }
  return {
    background: '#1e293b',
    color: '#f8fafc',
    border: '1px solid #334155',
    borderRadius: 5,
    padding: '3px 5px',
    fontSize: 10.5,
    cursor: 'pointer',
  };
}

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
    <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>{title}</div>
    {React.Children.count(children) === 0 ? (
      <div style={{ fontSize: 11, color: '#475569' }}>Noch keine Assets</div>
    ) : (
      children
    )}
  </div>
);

const AssetRow: React.FC<{
  label: string;
  meta: string;
  badgeColor: string;
  isOffline?: boolean;
  onPreview?: () => void;
  onRelink?: () => void;
  onDelete?: () => void;
  onAdd: () => void;
}> = ({ label, meta, badgeColor, isOffline, onPreview, onRelink, onDelete, onAdd }) => (
  <div
    style={{
      display: 'flex',
      flexDirection: 'column',
      gap: 5,
      background: '#131b2e',
      border: isOffline ? '1px solid rgba(245, 158, 11, 0.45)' : '1px solid #1e293b',
      borderRadius: 7,
      padding: '6px 8px',
    }}
  >
    <div
      onClick={onPreview}
      title={onPreview ? 'Vorschau öffnen' : undefined}
      style={{ minWidth: 0, cursor: onPreview ? 'pointer' : 'default' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span
          style={{
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: isOffline ? '#f59e0b' : badgeColor,
            flexShrink: 0,
          }}
        />
        <span style={{ fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {label}
        </span>
      </div>
      <div style={{ fontSize: 10.5, color: '#94a3b8', marginTop: 2 }}>
        {meta}
        {isOffline && <span style={{ color: '#fbbf24', fontWeight: 700 }}> · ⚠ Offline</span>}
      </div>
    </div>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        {onPreview && (
          <button onClick={onPreview} title="Vorschau öffnen" style={rowIconBtn()}>
            👁
          </button>
        )}
        {onRelink && (
          <button
            onClick={onRelink}
            title={isOffline ? 'Datei neu verknüpfen' : 'Datei ersetzen'}
            style={rowIconBtn(isOffline ? 'warn' : 'neutral')}
          >
            ↻
          </button>
        )}
        {onDelete && (
          <button onClick={onDelete} title="Medium löschen" style={rowIconBtn('danger')}>
            🗑
          </button>
        )}
      </div>
      <button
        onClick={onAdd}
        title="An Playhead auf Timeline einfügen"
        style={{
          background: '#1e293b',
          color: '#f8fafc',
          border: '1px solid #334155',
          borderRadius: 5,
          padding: '3px 7px',
          fontSize: 11,
          fontWeight: 600,
          cursor: 'pointer',
        }}
      >
        + TL
      </button>
    </div>
  </div>
);
