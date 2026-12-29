import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  packSpvContainer,
  runPreflight,
  usToSec,
  type ContainerInputEntry,
  type ExportProfileName,
} from '@splatstage/core';
import { optimizeSplatToSpz } from '@splatstage/renderer';
import type { SplatStagePlayerElement } from '@splatstage/player';
import { useProjectStore } from '../store/projectStore';

type SimPreset = 'desktop' | 'mobile' | 'tablet';

export const PreviewExportMode: React.FC = () => {
  const project = useProjectStore((s) => s.project);
  const assetRegistry = useProjectStore((s) => s.assetRegistry);
  const resolveAssetUrl = useProjectStore((s) => s.resolveAssetUrl);
  const hasAsset = useProjectStore((s) => s.hasAsset);
  const commitProject = useProjectStore((s) => s.commitProject);
  const registerAsset = useProjectStore((s) => s.registerAsset);
  const setWorkspace = useProjectStore((s) => s.setWorkspace);
  const setSceneFocusTab = useProjectStore((s) => s.setSceneFocusTab);
  const setMatchCutModalOpen = useProjectStore((s) => s.setMatchCutModalOpen);
  const setPlayheadUs = useProjectStore((s) => s.setPlayheadUs);

  const playerRef = useRef<SplatStagePlayerElement | null>(null);
  const lastLoadedSigRef = useRef<string>('');
  const [simPreset, setSimPreset] = useState<SimPreset>('desktop');
  const [rendererBackend, setRendererBackend] = useState<'spark' | 'playcanvas'>('spark');
  const [forceLite, setForceLite] = useState(false);
  const [serverHealth, setServerHealth] = useState<{ available: boolean; version: string | null } | null>(null);
  const [exportStatus, setExportStatus] = useState<string>('');
  const [publishedUrl, setPublishedUrl] = useState<string | null>(null);
  const [webPkgUrl, setWebPkgUrl] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const availableIds = useMemo(() => {
    const ids = new Set<string>();
    for (const v of Object.values(project.manifest.assets.videos)) {
      if (hasAsset(v.src)) ids.add(v.id);
    }
    for (const s of Object.values(project.manifest.assets.splats)) {
      if (hasAsset(s.lods.lite.src)) ids.add(s.id);
    }
    return ids;
  }, [project.manifest.assets, assetRegistry, hasAsset]);

  const estimatedBytes = useMemo(() => {
    let total = 0;
    const seen = new Set<string>();
    const addPath = (p: string, fallback = 0) => {
      if (seen.has(p)) return;
      seen.add(p);
      total +=
        assetRegistry[p]?.bytes?.byteLength ??
        assetRegistry[p]?.file?.size ??
        assetRegistry[p]?.byteLength ??
        fallback;
    };
    for (const v of Object.values(project.manifest.assets.videos)) addPath(v.src);
    for (const a of Object.values(project.manifest.assets.audio)) addPath(a.src);
    for (const s of Object.values(project.manifest.assets.splats)) {
      addPath(s.lods.lite.src, s.lods.lite.byteLength ?? 0);
      if (s.lods.high) addPath(s.lods.high.src, s.lods.high.byteLength ?? 0);
    }
    for (const fb of Object.values(project.manifest.assets.fallbackVideos)) addPath(fb);
    for (const p of Object.values(project.manifest.assets.posters)) addPath(p);
    return total;
  }, [project.manifest.assets, assetRegistry]);

  const preflight = useMemo(
    () => runPreflight(project, { availableAssetIds: availableIds, estimatedBytes }),
    [project, availableIds, estimatedBytes],
  );

  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.json())
      .then((d: { ffmpeg?: { available: boolean; version: string | null } }) => {
        if (d.ffmpeg) setServerHealth(d.ffmpeg);
      })
      .catch(() => setServerHealth({ available: false, version: null }));
  }, []);

  // Only reload <splat-stage> when playback-relevant manifest content changes (NOT privacy checkbox or export profile!)
  const playbackSig = useMemo(
    () =>
      JSON.stringify({
        durationUs: project.manifest.project.durationUs,
        branding: project.manifest.project.branding,
        assets: project.manifest.assets,
        timeline: project.manifest.timeline,
        spatialInteraction: project.manifest.spatialInteraction,
      }),
    [
      project.manifest.project.durationUs,
      project.manifest.project.branding,
      project.manifest.assets,
      project.manifest.timeline,
      project.manifest.spatialInteraction,
    ],
  );

  useEffect(() => {
    const el = playerRef.current;
    if (!el || lastLoadedSigRef.current === playbackSig) return;
    lastLoadedSigRef.current = playbackSig;
    void el.loadManifest(project.manifest, (logicalPath) => resolveAssetUrl(logicalPath));
  }, [playbackSig, project.manifest, resolveAssetUrl]);

  const fetchLogicalBytes = async (logicalPath: string): Promise<Uint8Array | null> => {
    const local = assetRegistry[logicalPath];
    if (local?.bytes) return local.bytes;
    if (local?.file) return new Uint8Array(await local.file.arrayBuffer());
    const url = resolveAssetUrl(logicalPath);
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      return new Uint8Array(await res.arrayBuffer());
    } catch {
      return null;
    }
  };

  const gatherMediaEntries = async (): Promise<ContainerInputEntry[]> => {
    const entries: ContainerInputEntry[] = [];
    const seen = new Set<string>();

    const pushPath = async (logicalPath: string | undefined) => {
      if (!logicalPath || seen.has(logicalPath)) return;
      seen.add(logicalPath);
      const bytes = await fetchLogicalBytes(logicalPath);
      if (bytes) entries.push({ path: logicalPath, bytes });
    };

    for (const v of Object.values(project.manifest.assets.videos)) await pushPath(v.src);
    for (const a of Object.values(project.manifest.assets.audio)) await pushPath(a.src);
    for (const s of Object.values(project.manifest.assets.splats)) {
      await pushPath(s.lods.lite.src);
      if (s.lods.high) await pushPath(s.lods.high.src);
      await pushPath(s.minimapImage);
      await pushPath(s.floorplanImage);
      for (const vRef of Object.values(s.variantSources ?? {})) {
        await pushPath(vRef.src);
      }
    }
    for (const fb of Object.values(project.manifest.assets.fallbackVideos)) await pushPath(fb);
    for (const poster of Object.values(project.manifest.assets.posters)) await pushPath(poster);
    for (const sub of Object.values(project.manifest.assets.subtitles ?? {})) {
      if (sub.cues && sub.cues.length > 0 && !seen.has(sub.src)) {
        seen.add(sub.src);
        const vtt =
          'WEBVTT\n\n' +
          sub.cues
            .map((c) => `${fmtVtt(c.startUs)} --> ${fmtVtt(c.endUs)}\n${c.text}\n`)
            .join('\n');
        entries.push({ path: sub.src, bytes: new TextEncoder().encode(vtt) });
      }
    }

    return entries;
  };

  const capturePosterBlob = async (): Promise<Uint8Array | null> => {
    const displayCanvas = playerRef.current?.shadowRoot?.querySelector('canvas.display') as HTMLCanvasElement | null;
    if (!displayCanvas) return null;
    const blob = await new Promise<Blob | null>((res) => displayCanvas.toBlob(res, 'image/webp', 0.85));
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  };

  // Real 720p Fallback-Video + WebP Poster Capture directly from the embedded player!
  const handleGenerateFallbackAndPoster = async () => {
    const el = playerRef.current;
    const displayCanvas = el?.shadowRoot?.querySelector('canvas.display') as HTMLCanvasElement | null;
    if (!el || !displayCanvas) {
      setExportStatus('Player-Vorschau ist noch nicht bereit.');
      return;
    }
    setExporting(true);
    try {
      // 1. Capture cover WebP poster
      setExportStatus('Erfasse Start-Poster (WebP)…');
      const posterBytes = await capturePosterBlob();
      if (posterBytes) {
        const posterPath = 'posters/cover.webp';
        const url = URL.createObjectURL(new Blob([posterBytes.buffer as ArrayBuffer], { type: 'image/webp' }));
        registerAsset(posterPath, { logicalPath: posterPath, name: 'cover.webp', url, bytes: posterBytes });
        commitProject((d) => {
          d.manifest.assets.posters.cover = posterPath;
        });
      }

      // 2. Capture guided 3DGS path as 720p Fallback-Video
      const splatClips = project.manifest.timeline.visualTrack.filter((c) => c.kind === '3dgs');
      if (splatClips.length === 0 || typeof MediaRecorder === 'undefined') {
        setExportStatus('Poster gespeichert (keine 3DGS-Segmente oder MediaRecorder nicht verfügbar).');
        return;
      }

      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
        ? 'video/webm;codecs=vp8'
        : MediaRecorder.isTypeSupported('video/webm')
          ? 'video/webm'
          : '';
      if (!mime) {
        setExportStatus('Poster gespeichert (Browser unterstützt kein Canvas-Recording).');
        return;
      }

      let created = 0;
      for (const clip of splatClips) {
        const recDurationSec = Math.min(8, Math.max(2, usToSec(clip.endUs - clip.startUs)));
        setExportStatus(`Zeichne 720p Fallback-Video für "${clip.id}" auf (${recDurationSec.toFixed(1)} s)…`);
        el.seekUs(clip.startUs);
        el.play();

        const stream = displayCanvas.captureStream(24);
        const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_000_000 });
        const chunks: Blob[] = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data.size > 0) chunks.push(ev.data);
        };
        const recorded = new Promise<Uint8Array>((resolve) => {
          recorder.onstop = async () => {
            const b = new Blob(chunks, { type: 'video/webm' });
            resolve(new Uint8Array(await b.arrayBuffer()));
          };
        });
        recorder.start(200);
        await new Promise((r) => setTimeout(r, recDurationSec * 1000));
        recorder.stop();
        stream.getTracks().forEach((t) => t.stop());
        el.pause();

        let finalBytes = await recorded;
        let ext = 'webm';
        let outMime = 'video/webm';

        // If FFmpeg companion server is active, transcode to standard H.264 720p faststart MP4!
        if (serverHealth?.available) {
          setExportStatus(`Codiere Fallback-Video "${clip.id}" als H.264 720p MP4 via FFmpeg…`);
          const res = await fetch('/api/transcode/video', {
            method: 'POST',
            headers: { 'X-Scale': '720p' },
            body: new Blob([finalBytes.buffer as ArrayBuffer]),
          });
          if (res.ok) {
            finalBytes = new Uint8Array(await res.arrayBuffer());
            ext = 'mp4';
            outMime = 'video/mp4';
          }
        }

        const fbPath = `video/fallback/${clip.id}_720p.${ext}`;
        const url = URL.createObjectURL(new Blob([finalBytes.buffer as ArrayBuffer], { type: outMime }));
        registerAsset(fbPath, { logicalPath: fbPath, name: `${clip.id}_720p.${ext}`, url, bytes: finalBytes });
        commitProject((d) => {
          d.manifest.assets.fallbackVideos[clip.id] = fbPath;
          const vc = d.manifest.timeline.visualTrack.find((c) => c.id === clip.id);
          if (vc) vc.fallbackVideoRef = clip.id;
        });
        created++;
      }
      setExportStatus(`Fertig: Cover-Poster (WebP) & ${created} Fallback-Video(s) ins Projekt eingebettet!`);
    } catch (err) {
      setExportStatus(`Fehler bei Fallback-Aufnahme: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  // Real Dual-LOD Pruning & SH0/SH1 Optimization using Spark WASM `transcodeSpz`
  const handleOptimizeDualLodSplats = async () => {
    setExporting(true);
    try {
      const splats = Object.values(project.manifest.assets.splats);
      let optimized = 0;
      for (const s of splats) {
        setExportStatus(`Optimiere Dual-LOD (SH0 Lite + SH1 High, Pruning α<0.02) für "${s.name ?? s.id}"…`);
        const rawBytes = await fetchLogicalBytes(s.lods.lite.src);
        if (!rawBytes) continue;

        const lite = await optimizeSplatToSpz(rawBytes, s.format, { maxSh: 0, opacityThreshold: 0.02 });
        const high = await optimizeSplatToSpz(rawBytes, s.format, { maxSh: 1, opacityThreshold: 0.015 });

        const litePath = `splats/${s.id}/lite.spz`;
        const highPath = `splats/${s.id}/high.spz`;
        const liteUrl = URL.createObjectURL(new Blob([lite.fileBytes.buffer as ArrayBuffer]));
        const highUrl = URL.createObjectURL(new Blob([high.fileBytes.buffer as ArrayBuffer]));

        registerAsset(litePath, { logicalPath: litePath, name: 'lite.spz', url: liteUrl, bytes: lite.fileBytes });
        registerAsset(highPath, { logicalPath: highPath, name: 'high.spz', url: highUrl, bytes: high.fileBytes });

        commitProject((d) => {
          const target = d.manifest.assets.splats[s.id];
          if (!target) return;
          target.format = 'spz';
          target.lods.lite = {
            ...target.lods.lite,
            src: litePath,
            shDegree: 0,
            byteLength: lite.fileBytes.byteLength,
          };
          target.lods.high = {
            ...(target.lods.high ?? target.lods.lite),
            src: highPath,
            shDegree: 1,
            byteLength: high.fileBytes.byteLength,
          };
        });
        optimized++;
      }
      setExportStatus(
        `Dual-LOD Optimierung abgeschlossen (${optimized} Splat(s) geprunt: Lite SH0 + High SH1).`,
      );
    } catch (err) {
      setExportStatus(`Splat-Optimierung Fehler: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const handleExportSpv = async (publishToServer: boolean) => {
    setExporting(true);
    setExportStatus('Packe Store-ZIP (.spv) mit Front-Index & SHA-256 Hashes…');
    try {
      const media = await gatherMediaEntries();
      const { bytes, index } = await packSpvContainer(media, project.manifest);
      const filename = `${project.manifest.project.id || 'tour'}.spv`;

      if (publishToServer) {
        const res = await fetch('/api/export/spv', {
          method: 'POST',
          headers: { 'X-Filename': filename },
          body: new Blob([bytes.buffer as ArrayBuffer]),
        });
        const data = (await res.json()) as { ok: boolean; streamUrl?: string; error?: string };
        if (!res.ok || !data.ok) throw new Error(data.error ?? 'Server-Export fehlgeschlagen');
        setPublishedUrl(data.streamUrl ?? null);
        setExportStatus(
          `Veröffentlicht (${(bytes.length / (1024 * 1024)).toFixed(2)} MB, ${Object.keys(index.entries).length} Dateien) – bereit für HTTP Range Streaming.`,
        );
      } else {
        const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
        setExportStatus(`Download gestartet: ${filename} (${(bytes.length / (1024 * 1024)).toFixed(2)} MB)`);
      }
    } catch (err) {
      setExportStatus(`Fehler: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const handleExportWebPackage = async () => {
    setExporting(true);
    setExportStatus('Erzeuge 1:1 entpacktes Web-Paket (für Server ohne HTTP-Range)…');
    try {
      const media = await gatherMediaEntries();
      const { bytes } = await packSpvContainer(media, project.manifest);
      const pkgName = `${project.manifest.project.id || 'tour'}_web`;

      const res = await fetch('/api/export/web-package', {
        method: 'POST',
        headers: { 'X-Package-Name': pkgName },
        body: new Blob([bytes.buffer as ArrayBuffer]),
      });
      if (res.ok) {
        const data = (await res.json()) as { ok: boolean; fileCount?: number; manifestUrl?: string; indexUrl?: string };
        if (data.ok) {
          setWebPkgUrl(data.manifestUrl ?? null);
          setExportStatus(
            `Web-Paket unter exports/${pkgName}/ erzeugt (${data.fileCount} Dateien + index.html + manifest.json).`,
          );
          return;
        }
      }
      // Browser offline fallback
      downloadTextFile('manifest.json', JSON.stringify(project.manifest, null, 2));
      setExportStatus('Server offline – manifest.json heruntergeladen.');
    } catch (err) {
      setExportStatus(`Web-Paket Fehler: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const handleFfmpegOptimizeMedia = async () => {
    setExporting(true);
    setExportStatus('Optimiere Videos (H.264 1-s-GOP + k1) & Audio (AAC-LC -16 LUFS) via FFmpeg…');
    try {
      let count = 0;
      for (const v of Object.values(project.manifest.assets.videos)) {
        const raw = await fetchLogicalBytes(v.src);
        if (!raw) continue;
        const clip = project.manifest.timeline.visualTrack.find((c) => c.assetId === v.id);
        const res = await fetch('/api/transcode/video', {
          method: 'POST',
          headers: { 'X-K1': String(clip?.k1Undistort ?? 0) },
          body: new Blob([raw.buffer as ArrayBuffer]),
        });
        if (!res.ok) throw new Error(`Video-Transcode HTTP ${res.status}`);
        const outBytes = new Uint8Array(await res.arrayBuffer());
        const outPath = v.src.replace(/\.[a-z0-9]+$/i, '.mp4');
        const outUrl = URL.createObjectURL(new Blob([outBytes.buffer as ArrayBuffer], { type: 'video/mp4' }));
        registerAsset(outPath, { logicalPath: outPath, name: `${v.id}.mp4`, url: outUrl, bytes: outBytes });
        commitProject((d) => {
          const target = d.manifest.assets.videos[v.id];
          if (target) {
            target.src = outPath;
            target.mime = 'video/mp4';
            target.undistorted = true;
          }
        });
        count++;
      }
      for (const a of Object.values(project.manifest.assets.audio)) {
        const raw = await fetchLogicalBytes(a.src);
        if (!raw) continue;
        const res = await fetch('/api/transcode/audio', {
          method: 'POST',
          body: new Blob([raw.buffer as ArrayBuffer]),
        });
        if (!res.ok) throw new Error(`Audio-Transcode HTTP ${res.status}`);
        const outBytes = new Uint8Array(await res.arrayBuffer());
        const outPath = a.src.replace(/\.[a-z0-9]+$/i, '.m4a');
        const outUrl = URL.createObjectURL(new Blob([outBytes.buffer as ArrayBuffer], { type: 'audio/mp4' }));
        registerAsset(outPath, { logicalPath: outPath, name: `${a.id}.m4a`, url: outUrl, bytes: outBytes });
        commitProject((d) => {
          const target = d.manifest.assets.audio[a.id];
          if (target) {
            target.src = outPath;
            target.mime = 'audio/mp4';
            target.loudnessLufs = -16;
          }
        });
        count++;
      }
      setExportStatus(`FFmpeg-Optimierung abgeschlossen (${count} Medien → H.264 1-s-GOP & AAC-LC −16 LUFS).`);
    } catch (err) {
      setExportStatus(`FFmpeg-Fehler: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const handleExportModularChunks = async () => {
    setExporting(true);
    setExportStatus('Erzeuge modularen Raum-Export (manifest.json + .spvchunk pro Splat-Raum)…');
    try {
      const media = await gatherMediaEntries();
      const splats = Object.values(project.manifest.assets.splats);
      const chunksMap: Record<string, string> = {};

      for (let i = 0; i < splats.length; i++) {
        const s = splats[i];
        const chunkName = `room_${String(i + 1).padStart(2, '0')}_${s.id}.spvchunk`;
        const prefix = s.lods.lite.src.includes('/')
          ? s.lods.lite.src.slice(0, s.lods.lite.src.lastIndexOf('/') + 1)
          : s.lods.lite.src;
        chunksMap[prefix] = chunkName;

        const roomEntries = media.filter((e) => e.path === s.lods.lite.src || e.path === s.lods.high?.src);
        const { bytes } = await packSpvContainer(roomEntries, project.manifest);
        const url = URL.createObjectURL(new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = chunkName;
        a.click();
        URL.revokeObjectURL(url);
      }

      const modularManifest = { ...project.manifest, chunks: chunksMap };
      downloadTextFile('manifest.json', JSON.stringify(modularManifest, null, 2));
      setExportStatus(`Modular-Export abgeschlossen (${splats.length} .spvchunk-Dateien + manifest.json mit Chunk-Map).`);
    } catch (err) {
      setExportStatus(`Modular-Export Fehler: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const simDims =
    simPreset === 'mobile'
      ? { width: 360, height: 640 }
      : simPreset === 'tablet'
        ? { width: 680, height: 500 }
        : { width: '100%', height: '100%' };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 380px', height: '100%', background: '#070a10' }}>
      {/* Live Embedded Player Preview */}
      <div style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 14px', borderBottom: '1px solid #1e293b', background: '#0b101b', fontSize: 12, flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <button onClick={() => setSimPreset('desktop')} style={pillStyle(simPreset === 'desktop')}>Desktop 16:9</button>
            <button onClick={() => setSimPreset('tablet')} style={pillStyle(simPreset === 'tablet')}>Tablet</button>
            <button onClick={() => setSimPreset('mobile')} style={pillStyle(simPreset === 'mobile')}>Smartphone 9:16</button>
            <label style={{ display: 'flex', alignItems: 'center', gap: 5, marginLeft: 8, color: '#cbd5e1' }}>
              <input type="checkbox" checked={forceLite} onChange={(e) => setForceLite(e.target.checked)} />
              Lite-Profil simulieren
            </label>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ color: '#94a3b8' }}>PoC-Renderer:</span>
            <select
              value={rendererBackend}
              onChange={(e) => setRendererBackend(e.target.value as 'spark' | 'playcanvas')}
              style={{ background: '#131b2e', color: '#f8fafc', border: '1px solid #243047', borderRadius: 5, padding: '3px 6px', fontSize: 11.5 }}
            >
              <option value="spark">Three.js + Spark 2.0 (WebGL2)</option>
              <option value="playcanvas">PlayCanvas (WebGPU/WebGL2 – .sog/.ply)</option>
            </select>
          </div>
        </div>

        <div style={{ flex: 1, display: 'grid', placeItems: 'center', background: '#05080f', padding: 16, overflow: 'auto' }}>
          <div
            style={{
              width: simDims.width,
              height: simDims.height,
              border: '1px solid #243047',
              borderRadius: 10,
              overflow: 'hidden',
              boxShadow: '0 16px 40px rgba(0,0,0,0.5)',
            }}
          >
            <splat-stage
              ref={(el: SplatStagePlayerElement | null) => {
                playerRef.current = el;
              }}
              quality={forceLite ? 'lite' : 'auto'}
              renderer={rendererBackend}
              brand-color={project.manifest.project.branding?.primaryColor ?? '#FF6B00'}
            />
          </div>
        </div>
      </div>

      {/* Right Preflight & Export Drawer */}
      <div style={{ borderLeft: '1px solid #1e293b', background: '#0b101b', padding: 14, display: 'flex', flexDirection: 'column', gap: 11, overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: '#cbd5e1' }}>PREFLIGHT & EXPORT</span>
          <span style={{ fontSize: 11, color: '#94a3b8' }}>
            ~{(estimatedBytes / (1024 * 1024)).toFixed(1)} MB
          </span>
        </div>

        <div style={{ fontSize: 11.5, padding: 8, borderRadius: 7, background: '#131b2e', border: '1px solid #1e293b' }}>
          FFmpeg Companion:{' '}
          {serverHealth?.available ? (
            <span style={{ color: '#4ade80', fontWeight: 700 }}>✓ Aktiv ({serverHealth.version?.slice(0, 26)})</span>
          ) : (
            <span style={{ color: '#f59e0b' }}>Offline (nur Browser-Export)</span>
          )}
        </div>

        <div>
          <label style={{ fontSize: 11, color: '#94a3b8' }}>Ziel-Exportprofil</label>
          <select
            value={project.manifest.exportProfile.name}
            onChange={(e) =>
              commitProject((d) => {
                const name = e.target.value as ExportProfileName;
                d.manifest.exportProfile.name = name;
                d.manifest.exportProfile.liteBudgetSplats = name === 'mobile' ? 180_000 : 250_000;
                d.manifest.exportProfile.highBudgetSplats = name === 'high' ? 1_500_000 : 620_000;
              })
            }
            style={{ width: '100%', marginTop: 4, background: '#131b2e', color: '#f8fafc', border: '1px solid #243047', padding: 6, borderRadius: 6, fontSize: 12 }}
          >
            <option value="mobile">Mobil (Lite ≤ 250k Splats, SH0, Budget 150 MB)</option>
            <option value="standard">Standard (Dual-LOD, 1080p, Budget 260 MB)</option>
            <option value="high">Hoch (bis 1,5M Splats, Budget 600 MB)</option>
          </select>
        </div>

        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 11.5, color: '#cbd5e1', background: '#131b2e', padding: 8, borderRadius: 7 }}>
          <input
            type="checkbox"
            checked={project.privacyChecklistConfirmed}
            onChange={(e) =>
              commitProject((d) => {
                d.privacyChecklistConfirmed = e.target.checked;
              })
            }
          />
          <span>Datenschutz bestätigt: Scan zeigt keine unbeteiligten Personen, Monitore oder vertraulichen Whiteboards.</span>
        </label>

        {/* Preflight Results */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: preflight.passed ? '#4ade80' : '#f87171' }}>
            Preflight: {preflight.blockers.length} Blocker · {preflight.warnings.length} Warnungen
          </div>
          {[...preflight.blockers, ...preflight.warnings].map((issue) => (
            <button
              key={issue.id}
              onClick={() => {
                if (issue.targetWorkspace === 'scene') {
                  setSceneFocusTab('zones');
                  setWorkspace('scene');
                } else if (issue.code === 'MATCH_NOT_CALIBRATED' || issue.code === 'MATCH_ERROR_HIGH') {
                  if (issue.targetTimeUs !== undefined) setPlayheadUs(issue.targetTimeUs);
                  setWorkspace('cut');
                  setMatchCutModalOpen(true);
                } else if (issue.targetTimeUs !== undefined) {
                  setPlayheadUs(issue.targetTimeUs);
                  setWorkspace('cut');
                }
              }}
              style={{
                textAlign: 'left',
                background: issue.severity === 'blocker' ? 'rgba(239, 68, 68, 0.14)' : 'rgba(245, 158, 11, 0.12)',
                border: `1px solid ${issue.severity === 'blocker' ? '#ef4444' : '#f59e0b'}`,
                color: '#f8fafc',
                borderRadius: 6,
                padding: '6px 8px',
                fontSize: 11,
                cursor: 'pointer',
              }}
            >
              {issue.severity === 'blocker' ? '⛔' : '⚠️'} {issue.message}
            </button>
          ))}
        </div>

        {/* Media Preparation */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid #1e293b', paddingTop: 10 }}>
          <div style={{ fontSize: 10.5, fontWeight: 700, color: '#64748b' }}>MEDIEN-OPTIMIERUNG (VOR EXPORT)</div>
          <button
            disabled={exporting}
            onClick={() => void handleOptimizeDualLodSplats()}
            style={exportBtnStyle(false, exporting)}
          >
            ✨ Dual-LOD Splats prunen (SH0 Lite + SH1 High)
          </button>
          <button
            disabled={exporting}
            onClick={() => void handleGenerateFallbackAndPoster()}
            style={exportBtnStyle(false, exporting)}
          >
            🎞 720p Fallback-Video & Poster erzeugen
          </button>
          <button
            disabled={!serverHealth?.available || exporting}
            onClick={() => void handleFfmpegOptimizeMedia()}
            style={exportBtnStyle(false, !serverHealth?.available || exporting)}
          >
            🎬 Video/Audio via FFmpeg (H.264 1s-GOP / AAC −16 LUFS)
          </button>
        </div>

        {/* Export Buttons */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid #1e293b', paddingTop: 10 }}>
          <div style={{ fontSize: 10.5, fontWeight: 700, color: '#64748b' }}>AUSLIEFERUNG (3 MODI)</div>
          <button
            disabled={!preflight.passed || exporting}
            onClick={() => void handleExportSpv(false)}
            style={exportBtnStyle(true, !preflight.passed || exporting)}
          >
            ⬇ .spv Single-File herunterladen
          </button>
          <button
            disabled={!preflight.passed || exporting}
            onClick={() => void handleExportSpv(true)}
            style={exportBtnStyle(false, !preflight.passed || exporting)}
          >
            ⚡ .spv auf lokalen Range-Server publizieren
          </button>
          <button
            disabled={!preflight.passed || exporting}
            onClick={() => void handleExportWebPackage()}
            style={exportBtnStyle(false, !preflight.passed || exporting)}
          >
            🌐 1:1 Web-Paket erzeugen (ohne Range-Support)
          </button>
          <button
            disabled={exporting}
            onClick={() => void handleExportModularChunks()}
            style={exportBtnStyle(false, exporting)}
          >
            🧩 Modular-Export (10–20 Räume .spvchunk)
          </button>
        </div>

        {exportStatus && (
          <div style={{ fontSize: 11.5, color: '#cbd5e1', background: '#131b2e', border: '1px solid #243047', padding: 8, borderRadius: 6 }}>
            {exportStatus}
          </div>
        )}

        {(publishedUrl || webPkgUrl) && (
          <div style={{ fontSize: 11, background: '#0f172a', border: '1px solid #334155', padding: 8, borderRadius: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {publishedUrl && (
              <div>
                <div style={{ color: '#4ade80', fontWeight: 700, marginBottom: 3 }}>Single-File .spv Embed:</div>
                <code style={{ wordBreak: 'break-all', color: '#93c5fd' }}>
                  {`<splat-stage src="${publishedUrl}"></splat-stage>`}
                </code>
              </div>
            )}
            {webPkgUrl && (
              <div>
                <div style={{ color: '#38bdf8', fontWeight: 700, marginBottom: 3 }}>Entpacktes Web-Paket:</div>
                <code style={{ wordBreak: 'break-all', color: '#93c5fd' }}>
                  {`<splat-stage src="${webPkgUrl}"></splat-stage>`}
                </code>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

function fmtVtt(us: number): string {
  const s = us / 1_000_000;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${sec.toFixed(3).padStart(6, '0')}`;
}

function downloadTextFile(name: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function pillStyle(active: boolean): React.CSSProperties {
  return {
    background: active ? '#ff6b00' : '#162033',
    color: '#fff',
    border: '1px solid #29364f',
    borderRadius: 999,
    padding: '4px 10px',
    fontSize: 11.5,
    fontWeight: 600,
    cursor: 'pointer',
  };
}

function exportBtnStyle(primary: boolean, disabled: boolean): React.CSSProperties {
  return {
    background: disabled ? '#1e293b' : primary ? '#ff6b00' : '#162033',
    color: disabled ? '#64748b' : '#fff',
    border: '1px solid #29364f',
    borderRadius: 7,
    padding: '7px 11px',
    fontSize: 11.5,
    fontWeight: 700,
    cursor: disabled ? 'not-allowed' : 'pointer',
  };
}
