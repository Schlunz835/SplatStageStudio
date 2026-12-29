import React, { useEffect, useRef, useState } from 'react';
import {
  eulerDegToQuat,
  formatTimecode,
  isImageAssetMime,
  type SplatAsset,
  type Vec3,
} from '@splatstage/core';
import { SparkSplatAdapter } from '@splatstage/renderer';
import { useProjectStore } from '../store/projectStore';

export type MediaPreviewTarget =
  | { kind: 'splat'; id: string }
  | { kind: 'video'; id: string }
  | { kind: 'audio'; id: string }
  | { kind: 'subtitle'; language: string };

interface MediaPreviewModalProps {
  target: MediaPreviewTarget;
  onClose: () => void;
  onAddToTimeline?: () => void;
  onRelink?: () => void;
  onDelete: () => void;
}

function formatBytesMb(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const SplatOrbitPreview: React.FC<{
  asset: SplatAsset;
  url: string;
}> = ({ asset, url }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');
  const orbitRef = useRef({
    target: [0, 1.0, 0] as Vec3,
    yaw: 0.4,
    pitch: 0.25,
    radius: 5.0,
    dragging: false,
    lastX: 0,
    lastY: 0,
  });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let disposed = false;
    let raf = 0;
    const adapter = new SparkSplatAdapter();

    const applyOrbitCamera = () => {
      const o = orbitRef.current;
      const cosP = Math.cos(o.pitch);
      const pos: Vec3 = [
        o.target[0] + o.radius * cosP * Math.sin(o.yaw),
        o.target[1] + o.radius * Math.sin(o.pitch),
        o.target[2] + o.radius * cosP * Math.cos(o.yaw),
      ];
      const yawDeg = (o.yaw * 180) / Math.PI;
      const pitchDeg = -(o.pitch * 180) / Math.PI;
      adapter.setCamera(
        {
          pos,
          rotQuat: eulerDegToQuat(yawDeg, pitchDeg, 0),
          fovVerticalDeg: 45,
        },
        canvas.width / Math.max(1, canvas.height),
      );
    };

    const renderLoop = () => {
      if (disposed) return;
      applyOrbitCamera();
      adapter.render();
      raf = requestAnimationFrame(renderLoop);
    };

    setStatus('loading');
    setErrorText('');

    void adapter
      .init(canvas, { splatBudget: 600_000 })
      .then(async () => {
        if (disposed) return;
        adapter.resize(canvas.width, canvas.height, 1);
        await adapter.loadSplat(asset.id, url, {
          format: asset.format,
          alignmentMatrix4x4: asset.alignmentMatrix4x4,
        });
        if (disposed) return;
        adapter.setActiveSplat(asset.id);
        const bounds = adapter.getSplatBounds(asset.id);
        if (bounds) {
          orbitRef.current.target = [...bounds.center] as Vec3;
          orbitRef.current.radius = Math.max(1.5, Math.min(20, bounds.radius * 2.2));
        }
        setStatus('ready');
        raf = requestAnimationFrame(renderLoop);
      })
      .catch((err) => {
        if (disposed) return;
        setErrorText(err instanceof Error ? err.message : String(err));
        setStatus('error');
      });

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      adapter.dispose();
    };
  }, [asset.id, asset.format, asset.alignmentMatrix4x4, url]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    orbitRef.current.dragging = true;
    orbitRef.current.lastX = e.clientX;
    orbitRef.current.lastY = e.clientY;
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const o = orbitRef.current;
    if (!o.dragging) return;
    const dx = e.clientX - o.lastX;
    const dy = e.clientY - o.lastY;
    o.lastX = e.clientX;
    o.lastY = e.clientY;
    o.yaw -= dx * 0.008;
    o.pitch = Math.max(-1.35, Math.min(1.35, o.pitch + dy * 0.008));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    orbitRef.current.dragging = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const o = orbitRef.current;
    o.radius = Math.max(0.6, Math.min(40, o.radius * (e.deltaY > 0 ? 1.12 : 0.89)));
  };

  return (
    <div style={{ position: 'relative', width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
      <canvas
        ref={canvasRef}
        width={720}
        height={420}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onWheel={handleWheel}
        style={{
          width: '100%',
          maxWidth: 720,
          aspectRatio: '720 / 420',
          borderRadius: 8,
          background: '#05080f',
          border: '1px solid #1e293b',
          cursor: 'grab',
          display: 'block',
        }}
      />
      {status === 'loading' && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            color: '#cbd5e1',
            fontSize: 13,
            pointerEvents: 'none',
          }}
        >
          ⏳ Lade 3DGS-Vorschau…
        </div>
      )}
      {status === 'error' && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            padding: 18,
            textAlign: 'center',
            color: '#fca5a5',
            fontSize: 12.5,
            background: 'rgba(15, 23, 42, 0.88)',
            borderRadius: 8,
          }}
        >
          Vorschau fehlgeschlagen: {errorText}
        </div>
      )}
      <div style={{ fontSize: 11, color: '#94a3b8' }}>
        Ziehen zum Drehen · Mausrad zum Zoomen
      </div>
    </div>
  );
};

export const MediaPreviewModal: React.FC<MediaPreviewModalProps> = ({
  target,
  onClose,
  onAddToTimeline,
  onRelink,
  onDelete,
}) => {
  const project = useProjectStore((s) => s.project);
  const assetRegistry = useProjectStore((s) => s.assetRegistry);
  const resolveAssetUrl = useProjectStore((s) => s.resolveAssetUrl);
  const hasAsset = useProjectStore((s) => s.hasAsset);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const { assets, project: projMeta } = project.manifest;
  let title = '';
  let subtitle = '';
  let logicalSrc = '';
  let offline = false;

  const splat = target.kind === 'splat' ? assets.splats[target.id] : undefined;
  const video = target.kind === 'video' ? assets.videos[target.id] : undefined;
  const audio = target.kind === 'audio' ? assets.audio[target.id] : undefined;
  const sub = target.kind === 'subtitle' ? assets.subtitles?.[target.language] : undefined;

  if (splat) {
    logicalSrc = splat.lods.lite.src;
    const byteLen =
      assetRegistry[logicalSrc]?.bytes?.byteLength ??
      assetRegistry[logicalSrc]?.file?.size ??
      assetRegistry[logicalSrc]?.byteLength ??
      splat.lods.lite.byteLength;
    title = splat.name ?? splat.id;
    subtitle = `3DGS-Scan · ${splat.format.toUpperCase()} · ~${Math.round(splat.lods.lite.splatCount / 1000)}k Splats · ${formatBytesMb(byteLen)}`;
    offline = !hasAsset(logicalSrc);
  } else if (video) {
    logicalSrc = video.src;
    const byteLen =
      assetRegistry[logicalSrc]?.bytes?.byteLength ??
      assetRegistry[logicalSrc]?.file?.size ??
      assetRegistry[logicalSrc]?.byteLength;
    const isImg = isImageAssetMime(video.mime);
    title = video.name ?? video.id;
    subtitle = isImg
      ? `Bild · ${video.width}×${video.height} · ${formatBytesMb(byteLen)}`
      : `Video · ${video.width}×${video.height} · ${(video.durationUs / 1_000_000).toFixed(1)}s · ${formatBytesMb(byteLen)}`;
    offline = !hasAsset(logicalSrc);
  } else if (audio) {
    logicalSrc = audio.src;
    const byteLen =
      assetRegistry[logicalSrc]?.bytes?.byteLength ??
      assetRegistry[logicalSrc]?.file?.size ??
      assetRegistry[logicalSrc]?.byteLength;
    title = audio.name ?? audio.id;
    subtitle = `Audio (${audio.category}) · ${(audio.durationUs / 1_000_000).toFixed(1)}s · ${formatBytesMb(byteLen)}`;
    offline = !hasAsset(logicalSrc);
  } else if (sub) {
    title = `${sub.label} (${sub.language})`;
    subtitle = `WebVTT-Untertitel · ${sub.cues?.length ?? 0} Zeilen`;
  }

  const resolvedUrl = logicalSrc ? resolveAssetUrl(logicalSrc) : '';

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 110,
        background: 'rgba(4, 7, 13, 0.86)',
        display: 'grid',
        placeItems: 'center',
        padding: 18,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 'min(820px, 94vw)',
          maxHeight: '90vh',
          background: '#0b101b',
          border: '1px solid #243047',
          borderRadius: 12,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxShadow: '0 20px 50px rgba(0, 0, 0, 0.6)',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '10px 14px',
            borderBottom: '1px solid #1e293b',
            background: '#111827',
            gap: 12,
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13.5, fontWeight: 700, color: '#f8fafc', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {title || 'Medien-Vorschau'}
            </div>
            <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 2 }}>{subtitle}</div>
          </div>
          <button onClick={onClose} style={btnStyle('neutral')} title="Schließen (Esc)">
            ✕
          </button>
        </div>

        {/* Body */}
        <div
          style={{
            padding: 16,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: 180,
            overflowY: 'auto',
            background: '#070a10',
          }}
        >
          {offline ? (
            <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, padding: 24 }}>
              <div style={{ fontSize: 13, color: '#fbbf24', fontWeight: 600 }}>
                ⚠ Datei ist aktuell nicht verknüpft (Offline)
              </div>
              <div style={{ fontSize: 11.5, color: '#94a3b8' }}>
                Verknüpfe die Datei neu, um die Vorschau anzuzeigen.
              </div>
              {onRelink && (
                <button onClick={onRelink} style={btnStyle('warn')}>
                  ↻ Datei verknüpfen
                </button>
              )}
            </div>
          ) : splat ? (
            <SplatOrbitPreview asset={splat} url={resolvedUrl} />
          ) : video ? (
            isImageAssetMime(video.mime) ? (
              <img
                src={resolvedUrl}
                alt={title}
                style={{
                  maxWidth: '100%',
                  maxHeight: '62vh',
                  objectFit: 'contain',
                  borderRadius: 8,
                  border: '1px solid #1e293b',
                  background: '#02040a',
                }}
              />
            ) : (
              <video
                src={resolvedUrl}
                controls
                autoPlay
                playsInline
                style={{
                  maxWidth: '100%',
                  maxHeight: '62vh',
                  borderRadius: 8,
                  border: '1px solid #1e293b',
                  background: '#02040a',
                }}
              />
            )
          ) : audio ? (
            <div style={{ width: '100%', maxWidth: 520, padding: '24px 12px', display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center' }}>
              <div style={{ fontSize: 32 }}>🔊</div>
              <audio src={resolvedUrl} controls autoPlay style={{ width: '100%' }} />
            </div>
          ) : sub ? (
            <div
              style={{
                width: '100%',
                maxHeight: '55vh',
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              {(sub.cues ?? []).length === 0 ? (
                <div style={{ fontSize: 12, color: '#64748b', textAlign: 'center' }}>Keine Untertitelzeilen enthalten.</div>
              ) : (
                (sub.cues ?? []).map((cue, idx) => (
                  <div
                    key={idx}
                    style={{
                      display: 'flex',
                      gap: 10,
                      background: '#111827',
                      border: '1px solid #1e293b',
                      borderRadius: 6,
                      padding: '6px 10px',
                      fontSize: 12,
                    }}
                  >
                    <span style={{ fontFamily: 'monospace', color: '#94a3b8', whiteSpace: 'nowrap', fontSize: 11 }}>
                      {formatTimecode(cue.startUs, projMeta.fps)} – {formatTimecode(cue.endUs, projMeta.fps)}
                    </span>
                    <span style={{ color: '#f1f5f9' }}>{cue.text}</span>
                  </div>
                ))
              )}
            </div>
          ) : (
            <div style={{ fontSize: 12, color: '#64748b' }}>Asset nicht mehr vorhanden.</div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '10px 14px',
            borderTop: '1px solid #1e293b',
            background: '#0d131f',
            gap: 8,
          }}
        >
          <button onClick={onDelete} style={btnStyle('danger')}>
            🗑 Löschen
          </button>
          <div style={{ display: 'flex', gap: 8 }}>
            {onAddToTimeline && (
              <button onClick={onAddToTimeline} style={btnStyle('primary')}>
                + Auf Timeline
              </button>
            )}
            <button onClick={onClose} style={btnStyle('neutral')}>
              Schließen
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

function btnStyle(variant: 'primary' | 'neutral' | 'danger' | 'warn'): React.CSSProperties {
  const styles: Record<typeof variant, React.CSSProperties> = {
    primary: { background: '#ff6b00', color: '#fff', border: '1px solid transparent' },
    neutral: { background: '#162033', color: '#f8fafc', border: '1px solid #29364f' },
    danger: { background: '#7f1d1d', color: '#fee2e2', border: '1px solid #dc2626' },
    warn: { background: '#b45309', color: '#fff', border: '1px solid #f59e0b' },
  };
  return {
    ...styles[variant],
    borderRadius: 6,
    padding: '5px 11px',
    fontSize: 11.5,
    fontWeight: 600,
    cursor: 'pointer',
  };
}
