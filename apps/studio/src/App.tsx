import React, { useEffect, useRef, useState } from 'react';
import { type SprojProject, type TimelineFps } from '@splatstage/core';
import { CameraInspector } from './components/CameraInspector';
import { LiveCameraView } from './components/LiveCameraView';
import { MatchCutModal } from './components/MatchCutModal';
import { MediaPool } from './components/MediaPool';
import { PreviewExportMode } from './components/PreviewExportMode';
import { SceneAlignmentMode } from './components/SceneAlignmentMode';
import { TimelineCanvas } from './components/TimelineCanvas';
import { TopDownView } from './components/TopDownView';
import { useProjectStore } from './store/projectStore';

declare global {
  namespace JSX {
    interface IntrinsicElements {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      'splat-stage': any;
    }
  }
}

export default function App() {
  const project = useProjectStore((s) => s.project);
  const workspace = useProjectStore((s) => s.workspace);
  const demoLoading = useProjectStore((s) => s.demoLoading);
  const undoCount = useProjectStore((s) => s.undoStack.length);
  const redoCount = useProjectStore((s) => s.redoStack.length);
  const matchCutOpen = useProjectStore((s) => s.matchCutModalOpen);

  const setWorkspace = useProjectStore((s) => s.setWorkspace);
  const setFps = useProjectStore((s) => s.setFps);
  const commitProject = useProjectStore((s) => s.commitProject);
  const undo = useProjectStore((s) => s.undo);
  const redo = useProjectStore((s) => s.redo);
  const loadDemoProject = useProjectStore((s) => s.loadDemoProject);
  const replaceProject = useProjectStore((s) => s.replaceProject);
  const restoreAutosaveIfAny = useProjectStore((s) => s.restoreAutosaveIfAny);

  const sprojInputRef = useRef<HTMLInputElement>(null);
  const [headerToast, setHeaderToast] = useState<string | null>(null);
  const [mountedWorkspaces, setMountedWorkspaces] = useState<{ scene: boolean; cut: boolean }>({
    scene: workspace === 'scene',
    cut: workspace === 'cut',
  });

  useEffect(() => {
    if (workspace === 'scene' && !mountedWorkspaces.scene) {
      setMountedWorkspaces((p) => ({ ...p, scene: true }));
    } else if (workspace === 'cut' && !mountedWorkspaces.cut) {
      setMountedWorkspaces((p) => ({ ...p, cut: true }));
    }
  }, [workspace, mountedWorkspaces.scene, mountedWorkspaces.cut]);

  useEffect(() => {
    void restoreAutosaveIfAny();
  }, [restoreAutosaveIfAny]);

  // Global Undo / Redo (Cmd/Ctrl + Z, Cmd/Ctrl + Shift + Z / Ctrl + Y)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return;

      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      if (e.code === 'KeyZ' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((e.code === 'KeyZ' && e.shiftKey) || e.code === 'KeyY') {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [undo, redo]);

  const showToast = (msg: string) => {
    setHeaderToast(msg);
    window.setTimeout(() => {
      setHeaderToast((prev) => (prev === msg ? null : prev));
    }, 3200);
  };

  const handleSaveSproj = async () => {
    const json = JSON.stringify(project, null, 2);
    const id = project.manifest.project.id || 'projekt';
    // Also persist to local companion server if reachable
    try {
      await fetch(`/api/projects/${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: json,
      });
    } catch {
      // Offline browser fallback still downloads file
    }
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${id}.sproj.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Projekt "${id}.sproj.json" gespeichert.`);
  };

  const handleOpenSproj = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as SprojProject;
      if (!parsed?.manifest?.project?.durationUs) {
        throw new Error('Ungültige .sproj Projektdatei.');
      }
      replaceProject(parsed);
      showToast(`Projekt "${parsed.manifest.project.title}" geöffnet.`);
    } catch (err) {
      showToast(`Fehler beim Öffnen: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100vw', height: '100vh', background: '#070a10' }}>
      {/* Studio Top Bar */}
      <header
        style={{
          height: 46,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 14px',
          background: '#0d131f',
          borderBottom: '1px solid #1e293b',
          flexShrink: 0,
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <span style={{ width: 10, height: 10, borderRadius: 3, background: '#ff6b00' }} />
            <strong style={{ fontSize: 13.5, letterSpacing: '0.02em' }}>SplatStage Studio</strong>
          </div>
          <span style={{ fontSize: 12, color: '#64748b' }}>|</span>
          <input
            value={project.manifest.project.title}
            onChange={(e) =>
              commitProject((d) => {
                d.manifest.project.title = e.target.value;
              })
            }
            title="Projekttitel bearbeiten"
            style={{
              background: 'transparent',
              color: '#e2e8f0',
              border: '1px solid transparent',
              borderRadius: 5,
              padding: '2px 6px',
              fontSize: 12,
              width: 210,
              minWidth: 100,
              outline: 'none',
            }}
            onFocus={(e) => (e.currentTarget.style.borderColor = '#334155')}
            onBlur={(e) => (e.currentTarget.style.borderColor = 'transparent')}
          />
        </div>

        {/* 3 Focused V1.0 Workspace Modes */}
        <nav style={{ display: 'flex', gap: 4, background: '#070a10', padding: 3, borderRadius: 8, border: '1px solid #1e293b', flexShrink: 0 }}>
          <button onClick={() => setWorkspace('scene')} style={modeTabStyle(workspace === 'scene')}>
            1. Szene & Ausrichtung
          </button>
          <button onClick={() => setWorkspace('cut')} style={modeTabStyle(workspace === 'cut')}>
            2. Schnitt, Kamera & Match-Cut
          </button>
          <button onClick={() => setWorkspace('export')} style={modeTabStyle(workspace === 'export')}>
            3. Vorschau & Export
          </button>
        </nav>

        {/* Actions */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <button onClick={undo} disabled={undoCount === 0} style={topBtnStyle(false, undoCount === 0)} title="Rückgängig (Cmd/Ctrl+Z)">
            ↶ Undo
          </button>
          <button onClick={redo} disabled={redoCount === 0} style={topBtnStyle(false, redoCount === 0)} title="Wiederholen (Cmd/Ctrl+Shift+Z)">
            ↷ Redo
          </button>
          <select
            value={project.manifest.project.fps}
            onChange={(e) => setFps(Number(e.target.value) as TimelineFps)}
            title="Timeline-Einrastung (intern Integer-Mikrosekunden)"
            style={{ background: '#162033', color: '#f8fafc', border: '1px solid #29364f', borderRadius: 5, padding: '4px 6px', fontSize: 11 }}
          >
            {[24, 25, 30, 50, 60].map((f) => (
              <option key={f} value={f}>{f} fps</option>
            ))}
          </select>
          <button onClick={() => void handleSaveSproj()} style={topBtnStyle(false, false)}>
            💾 .sproj
          </button>
          <button onClick={() => sprojInputRef.current?.click()} style={topBtnStyle(false, false)}>
            📂 Öffnen
          </button>
          <input
            ref={sprojInputRef}
            type="file"
            accept=".json,.sproj"
            style={{ display: 'none' }}
            onChange={(e) => {
              void handleOpenSproj(e.target.files?.[0]);
              e.currentTarget.value = '';
            }}
          />
          <button
            disabled={demoLoading}
            onClick={() => void loadDemoProject()}
            style={topBtnStyle(true, demoLoading)}
          >
            {demoLoading ? '⏳ Lade Demo…' : '✦ Demo-Projekt laden'}
          </button>
        </div>
      </header>

      {headerToast && (
        <div
          style={{
            position: 'fixed',
            top: 54,
            right: 16,
            zIndex: 120,
            background: '#131b2e',
            border: '1px solid #ff6b00',
            color: '#f8fafc',
            borderRadius: 8,
            padding: '7px 14px',
            fontSize: 12,
            boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
          }}
        >
          {headerToast}
        </div>
      )}

      {/* Main Content */}
      <main style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
        {mountedWorkspaces.scene && (
          <div style={{ display: workspace === 'scene' ? 'block' : 'none', width: '100%', height: '100%' }}>
            <SceneAlignmentMode />
          </div>
        )}
        {mountedWorkspaces.cut && (
          <div
            style={{
              display: workspace === 'cut' ? 'grid' : 'none',
              gridTemplateRows: 'minmax(0, 1fr) 276px',
              height: '100%',
              minHeight: 0,
              overflow: 'hidden',
            }}
          >
            <div style={{ display: 'grid', gridTemplateColumns: '230px minmax(0, 1fr) minmax(0, 1.2fr) 300px', height: '100%', minHeight: 0, overflow: 'hidden' }}>
              <MediaPool />
              <TopDownView />
              <LiveCameraView />
              <CameraInspector />
            </div>
            <div style={{ position: 'relative', zIndex: 5, minHeight: 0, overflow: 'hidden' }}>
              <TimelineCanvas />
            </div>
          </div>
        )}
        {workspace === 'export' && <PreviewExportMode />}
      </main>

      {matchCutOpen && <MatchCutModal />}
    </div>
  );
}

function modeTabStyle(active: boolean): React.CSSProperties {
  return {
    background: active ? '#ff6b00' : 'transparent',
    color: active ? '#fff' : '#94a3b8',
    border: 'none',
    borderRadius: 6,
    padding: '5px 12px',
    fontSize: 12,
    fontWeight: 700,
    cursor: 'pointer',
  };
}

function topBtnStyle(primary: boolean, disabled: boolean): React.CSSProperties {
  return {
    background: disabled ? '#0f1626' : primary ? '#2563eb' : '#162033',
    color: disabled ? '#475569' : '#f8fafc',
    border: '1px solid #29364f',
    borderRadius: 5,
    padding: '4px 9px',
    fontSize: 11.5,
    fontWeight: 600,
    cursor: disabled ? 'not-allowed' : 'pointer',
  };
}
