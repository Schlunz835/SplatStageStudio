import React, { useEffect, useState } from 'react';
import {
  DEFAULT_COLOR_MATCH,
  SPLAT_TRANSITION_EFFECT_OPTIONS,
  computePathDynamics,
  eulerDegToQuat,
  evaluateTimeline,
  focalToFovDeg,
  fovToFocalMm,
  frameDurationUs,
  framesToUs,
  quatToEulerDeg,
  secToUs,
  snapDurationUsToFps,
  snapUsToFps,
  usToFrames,
  usToSec,
  type AudioCategory,
  type ClockBehavior,
  type NavigationMode,
  type PositionInterpolation,
  type RotationInterpolation,
  type SplatTransitionEffect,
  type SpvManifest,
  type TimelineFps,
  type TimeUs,
  type TransitionCurve,
  type TransitionType,
  type VisualClip,
} from '@splatstage/core';
import { useProjectStore } from '../store/projectStore';

function formatVisualClipOption(clip: VisualClip, assets: SpvManifest['assets']): string {
  const name =
    clip.kind === 'video'
      ? assets.videos[clip.assetId]?.name ?? clip.assetId
      : assets.splats[clip.assetId]?.name ?? clip.assetId;
  const icon = clip.kind === 'video' ? '▶' : '◆';
  return `${icon} ${name} (${usToSec(clip.startUs).toFixed(1)}–${usToSec(clip.endUs).toFixed(1)}s)`;
}

const SENSOR_PRESETS: Array<{ label: string; widthMm: number; heightMm: number }> = [
  { label: 'Vollformat (36×24)', widthMm: 36, heightMm: 20.25 },
  { label: 'APS-C (23.5×15.6)', widthMm: 23.5, heightMm: 13.2 },
  { label: 'MFT (17.3×13)', widthMm: 17.3, heightMm: 9.73 },
  { label: 'Smartphone (6.4×4.8)', widthMm: 6.4, heightMm: 3.6 },
];

export const CameraInspector: React.FC = () => {
  const project = useProjectStore((s) => s.project);
  const playheadUs = useProjectStore((s) => s.playheadUs);
  const selection = useProjectStore((s) => s.selection);
  const selectedKeyframeIndex = useProjectStore((s) => s.selectedKeyframeIndex);
  const setSelectedKeyframeIndex = useProjectStore((s) => s.setSelectedKeyframeIndex);
  const setSelection = useProjectStore((s) => s.setSelection);
  const setPlayheadUs = useProjectStore((s) => s.setPlayheadUs);
  const commitProject = useProjectStore((s) => s.commitProject);
  const pushUndoSnapshot = useProjectStore((s) => s.pushUndoSnapshot);
  const updateProjectSilent = useProjectStore((s) => s.updateProjectSilent);
  const setMatchCutModalOpen = useProjectStore((s) => s.setMatchCutModalOpen);

  const [tab, setTab] = useState<'camera' | 'clip' | 'hotspots'>('camera');

  // Auto-switch to Clip tab when user selects a non-3DGS timeline item (video, audio, overlay, transition, zone)
  useEffect(() => {
    if (!selection) return;
    if (selection.kind === 'audio' || selection.kind === 'overlay' || selection.kind === 'transition' || selection.kind === 'zone') {
      setTab('clip');
    } else if (selection.kind === 'visual') {
      const vc = project.manifest.timeline.visualTrack.find((c) => c.id === selection.id);
      if (vc?.kind === 'video') setTab('clip');
      else if (vc?.kind === '3dgs') setTab('camera');
    }
  }, [selection?.kind, selection?.id]);

  const frame = evaluateTimeline(project.manifest, playheadUs);
  const selectedVisual =
    selection?.kind === 'visual'
      ? project.manifest.timeline.visualTrack.find((c) => c.id === selection.id) ?? null
      : null;

  const clip =
    (selectedVisual?.kind === '3dgs' ? selectedVisual : null) ??
    frame.activeSplatClip ??
    project.manifest.timeline.visualTrack.find((c) => c.kind === '3dgs') ??
    null;

  const hotspots = project.manifest.spatialInteraction.hotspots ?? [];
  const chapters = project.manifest.timeline.chapters;

  const renderCameraTab = () => {
    if (!clip || !clip.cameraPath) {
      return (
        <div style={{ padding: 12, fontSize: 12, color: '#64748b' }}>
          Kein 3DGS-Segment vorhanden. Füge links im Medien-Pool eine Splat-Szene auf die Timeline ein.
        </div>
      );
    }

    const kfs = clip.cameraPath.keyframes;
    const activeIdx =
      selectedKeyframeIndex !== null && kfs[selectedKeyframeIndex] ? selectedKeyframeIndex : 0;
    const kf = kfs[activeIdx];
    if (!kf) return null;

    const euler = quatToEulerDeg(kf.rotQuat);
    const dynamics = computePathDynamics(clip.cameraPath);
    const colorMatch = { ...DEFAULT_COLOR_MATCH, ...(clip.colorMatch ?? {}) };

    const updateKf = (fn: (target: NonNullable<typeof kf>) => void) => {
      commitProject((d) => {
        const c = d.manifest.timeline.visualTrack.find((v) => v.id === clip.id);
        const target = c?.cameraPath?.keyframes[activeIdx];
        if (target) fn(target);
      });
    };

    const upsertKeyframeAtPlayhead = () => {
      const tRel = Math.max(0, playheadUs - clip.startUs);
      const pose = frame.cameraPose ?? {
        pos: [0, 1.6, 3],
        rotQuat: eulerDegToQuat(0, 0, 0),
        fovVerticalDeg: 45,
        focalMm: 24,
        sensorWidthMm: 36,
      };
      commitProject((d) => {
        const c = d.manifest.timeline.visualTrack.find((v) => v.id === clip.id);
        if (!c?.cameraPath) return;
        const idx = c.cameraPath.keyframes.findIndex((k) => Math.abs(k.tRelUs - tRel) < 80_000);
        if (idx >= 0) {
          c.cameraPath.keyframes[idx].pos = [...pose.pos];
          c.cameraPath.keyframes[idx].rotQuat = [...pose.rotQuat];
        } else {
          c.cameraPath.keyframes.push({
            id: `kf_${Date.now()}`,
            tRelUs: tRel,
            pos: [...pose.pos],
            rotQuat: [...pose.rotQuat],
            fovVerticalDeg: pose.fovVerticalDeg,
            sensorWidthMm: pose.sensorWidthMm,
            focalMm: pose.focalMm,
          });
          c.cameraPath.keyframes.sort((a, b) => a.tRelUs - b.tRelUs);
        }
      });
    };

    const deleteSelectedKeyframe = () => {
      if (kfs.length <= 1) return;
      commitProject((d) => {
        const c = d.manifest.timeline.visualTrack.find((v) => v.id === clip.id);
        if (!c?.cameraPath) return;
        c.cameraPath.keyframes.splice(activeIdx, 1);
      });
      setSelectedKeyframeIndex(Math.max(0, activeIdx - 1));
    };

    const updateColorSilent = (patch: Partial<typeof colorMatch>) => {
      updateProjectSilent((d) => {
        const c = d.manifest.timeline.visualTrack.find((v) => v.id === clip.id);
        if (c) c.colorMatch = { ...DEFAULT_COLOR_MATCH, ...(c.colorMatch ?? {}), ...patch };
      });
    };

    return (
      <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 9, overflowY: 'auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
          <button
            style={smallBtn}
            onClick={() => {
              const prev = Math.max(0, activeIdx - 1);
              setSelectedKeyframeIndex(prev);
              setPlayheadUs(clip.startUs + kfs[prev].tRelUs);
            }}
          >
            ⇤
          </button>
          <span
            style={{ fontSize: 11.5, fontWeight: 700, cursor: 'pointer' }}
            title="Playhead auf diesen Keyframe springen"
            onClick={() => setPlayheadUs(clip.startUs + kf.tRelUs)}
          >
            ◆ KF {activeIdx + 1}/{kfs.length} ({usToSec(kf.tRelUs).toFixed(1)}s)
          </span>
          <button
            style={smallBtn}
            onClick={() => {
              const next = Math.min(kfs.length - 1, activeIdx + 1);
              setSelectedKeyframeIndex(next);
              setPlayheadUs(clip.startUs + kfs[next].tRelUs);
            }}
          >
            ⇥
          </button>
        </div>

        <div style={{ display: 'flex', gap: 6 }}>
          <button style={{ ...smallBtn, flex: 1, background: '#2563eb' }} onClick={upsertKeyframeAtPlayhead}>
            ◆ Keyframe am Playhead
          </button>
          <button style={smallBtn} onClick={deleteSelectedKeyframe} disabled={kfs.length <= 1} title="Keyframe löschen">
            ✕
          </button>
        </div>

        {dynamics.warnings.length > 0 && (
          <div style={{ background: 'rgba(245, 158, 11, 0.14)', border: '1px solid #f59e0b', borderRadius: 6, padding: 6, fontSize: 11, color: '#fde68a' }}>
            ⚠ Hohe Geschwindigkeit: {dynamics.maxSpeedMs.toFixed(2)} m/s · {dynamics.maxAngularDegS.toFixed(0)} °/s
          </div>
        )}

        <GroupTitle title="Position (Meter)" />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 5 }}>
          {(['X', 'Y', 'Z'] as const).map((axis, i) => (
            <NumField
              key={axis}
              label={axis}
              value={Number(kf.pos[i].toFixed(2))}
              step={0.1}
              onChange={(v) => updateKf((t) => { t.pos[i] = v; })}
            />
          ))}
        </div>

        <GroupTitle title="Rotation (Grad)" />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 5 }}>
          <NumField
            label="Yaw"
            value={Number(euler.yaw.toFixed(1))}
            step={1}
            onChange={(v) => updateKf((t) => { t.lookAt = undefined; t.rotQuat = eulerDegToQuat(v, euler.pitch, euler.roll); })}
          />
          <NumField
            label="Pitch"
            value={Number(euler.pitch.toFixed(1))}
            step={1}
            onChange={(v) => updateKf((t) => { t.lookAt = undefined; t.rotQuat = eulerDegToQuat(euler.yaw, v, euler.roll); })}
          />
          <NumField
            label="Roll"
            value={Number(euler.roll.toFixed(1))}
            step={1}
            onChange={(v) => updateKf((t) => { t.lookAt = undefined; t.rotQuat = eulerDegToQuat(euler.yaw, euler.pitch, v); })}
          />
        </div>

        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#cbd5e1' }}>
          <input
            type="checkbox"
            checked={Boolean(kf.lookAt)}
            onChange={(e) =>
              updateKf((t) => {
                t.lookAt = e.target.checked ? [0, 1.3, -2] : undefined;
              })
            }
          />
          Look-At-Ziel fixieren
        </label>
        {kf.lookAt && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 5 }}>
            {(['Ziel X', 'Ziel Y', 'Ziel Z'] as const).map((lbl, i) => (
              <NumField
                key={lbl}
                label={lbl}
                value={Number(kf.lookAt![i].toFixed(2))}
                step={0.1}
                onChange={(v) => updateKf((t) => { if (t.lookAt) t.lookAt[i] = v; })}
              />
            ))}
          </div>
        )}

        <GroupTitle title="Optik, Sensor & Clipping" />
        <select
          value={kf.sensorWidthMm}
          onChange={(e) => {
            const preset = SENSOR_PRESETS.find((p) => p.widthMm === Number(e.target.value));
            if (!preset) return;
            updateKf((t) => {
              t.sensorWidthMm = preset.widthMm;
              t.sensorHeightMm = preset.heightMm;
              t.fovVerticalDeg = Number(focalToFovDeg(t.focalMm, preset.heightMm).toFixed(2));
            });
          }}
          style={inputStyle}
        >
          {SENSOR_PRESETS.map((p) => (
            <option key={p.label} value={p.widthMm}>{p.label}</option>
          ))}
        </select>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
          <NumField
            label="Brennweite mm"
            value={Number(kf.focalMm.toFixed(1))}
            step={1}
            onChange={(mm) =>
              updateKf((t) => {
                const safeMm = Math.max(8, Math.min(200, mm));
                t.focalMm = safeMm;
                const sH = t.sensorHeightMm ?? t.sensorWidthMm * (9 / 16);
                t.fovVerticalDeg = Number(focalToFovDeg(safeMm, sH).toFixed(2));
              })
            }
          />
          <NumField
            label="FOV Vert. °"
            value={Number(kf.fovVerticalDeg.toFixed(1))}
            step={1}
            onChange={(fov) =>
              updateKf((t) => {
                const safeFov = Math.max(12, Math.min(115, fov));
                t.fovVerticalDeg = safeFov;
                const sH = t.sensorHeightMm ?? t.sensorWidthMm * (9 / 16);
                t.focalMm = Number(fovToFocalMm(safeFov, sH).toFixed(1));
              })
            }
          />
          <NumField
            label="Near Clip (m)"
            value={Number((kf.nearClip ?? 0.05).toFixed(2))}
            step={0.05}
            onChange={(v) => updateKf((t) => { t.nearClip = Math.max(0.01, Math.min(5, v)); })}
          />
          <NumField
            label="Far Clip (m)"
            value={Number((kf.farClip ?? 500).toFixed(0))}
            step={10}
            onChange={(v) => updateKf((t) => { t.farClip = Math.max(10, Math.min(2000, v)); })}
          />
        </div>

        <GroupTitle title="Pfad & Interpolation" />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
          <select
            value={clip.cameraPath.positionInterpolation}
            onChange={(e) =>
              commitProject((d) => {
                const c = d.manifest.timeline.visualTrack.find((v) => v.id === clip.id);
                if (c?.cameraPath) c.cameraPath.positionInterpolation = e.target.value as PositionInterpolation;
              })
            }
            style={inputStyle}
          >
            <option value="catmull-rom-centripetal">Catmull-Rom</option>
            <option value="cubic-bezier">Kub. Bezier</option>
            <option value="linear">Linear</option>
            <option value="hold">Halten</option>
          </select>
          <select
            value={clip.cameraPath.rotationInterpolation}
            onChange={(e) =>
              commitProject((d) => {
                const c = d.manifest.timeline.visualTrack.find((v) => v.id === clip.id);
                if (c?.cameraPath) c.cameraPath.rotationInterpolation = e.target.value as RotationInterpolation;
              })
            }
            style={inputStyle}
          >
            <option value="squad">SQUAD</option>
            <option value="slerp">SLERP</option>
          </select>
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#cbd5e1' }}>
          <input
            type="checkbox"
            checked={clip.cameraPath.constantSpeed}
            onChange={(e) =>
              commitProject((d) => {
                const c = d.manifest.timeline.visualTrack.find((v) => v.id === clip.id);
                if (c?.cameraPath) c.cameraPath.constantSpeed = e.target.checked;
              })
            }
          />
          Konstante Geschwindigkeit (Bogenlänge)
        </label>

        <GroupTitle title="Echtzeit Shader-Farbangleich" />
        <SliderField
          label={`Belichtung (${colorMatch.exposureEv.toFixed(2)} EV)`}
          min={-1.5}
          max={1.5}
          step={0.04}
          value={colorMatch.exposureEv}
          onStart={pushUndoSnapshot}
          onChange={(val) => updateColorSilent({ exposureEv: val })}
        />
        <SliderField
          label={`Weißabgleich (${colorMatch.whiteBalanceK} K)`}
          min={3000}
          max={8000}
          step={50}
          value={colorMatch.whiteBalanceK}
          onStart={pushUndoSnapshot}
          onChange={(val) => updateColorSilent({ whiteBalanceK: val })}
        />
        <SliderField
          label={`Kontrast (${colorMatch.contrast.toFixed(2)})`}
          min={0.6}
          max={1.5}
          step={0.02}
          value={colorMatch.contrast}
          onStart={pushUndoSnapshot}
          onChange={(val) => updateColorSilent({ contrast: val })}
        />
        <SliderField
          label={`Sättigung (${colorMatch.saturation.toFixed(2)})`}
          min={0}
          max={1.8}
          step={0.02}
          value={colorMatch.saturation}
          onStart={pushUndoSnapshot}
          onChange={(val) => updateColorSilent({ saturation: val })}
        />
        <SliderField
          label={`Gamma (${(colorMatch.gamma ?? 1).toFixed(2)})`}
          min={0.6}
          max={1.6}
          step={0.02}
          value={colorMatch.gamma ?? 1}
          onStart={pushUndoSnapshot}
          onChange={(val) => updateColorSilent({ gamma: val })}
        />
        <button
          onClick={() =>
            commitProject((d) => {
              const c = d.manifest.timeline.visualTrack.find((v) => v.id === clip.id);
              if (c) c.colorMatch = { ...DEFAULT_COLOR_MATCH };
            })
          }
          style={smallBtn}
        >
          Grading zurücksetzen
        </button>

        <button
          onClick={() => {
            const trs = project.manifest.timeline.transitions;
            const matchingTr = trs.find((t) => t.toClipId === clip.id || t.fromClipId === clip.id);
            const videos = project.manifest.timeline.visualTrack.filter((c) => c.kind === 'video');
            let videoClipId: string | undefined;
            if (matchingTr) {
              const otherId = matchingTr.toClipId === clip.id ? matchingTr.fromClipId : matchingTr.toClipId;
              const other = project.manifest.timeline.visualTrack.find((c) => c.id === otherId);
              if (other?.kind === 'video') videoClipId = other.id;
            }
            if (!videoClipId && videos.length > 0) {
              const closest = [...videos].sort((a, b) => {
                const da = Math.min(Math.abs(a.endUs - clip.startUs), Math.abs(clip.endUs - a.startUs));
                const db = Math.min(Math.abs(b.endUs - clip.startUs), Math.abs(clip.endUs - b.startUs));
                return da - db;
              })[0];
              videoClipId = closest?.id;
            }
            setMatchCutModalOpen(true, {
              splatClipId: clip.id,
              videoClipId,
              transitionId: matchingTr?.id,
            });
          }}
          style={{
            marginTop: 2,
            background: '#ff6b00',
            color: '#fff',
            border: 'none',
            borderRadius: 6,
            padding: '7px 10px',
            fontSize: 12,
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          Auf Video-Frame matchen (PnP / COLMAP)
        </button>
      </div>
    );
  };

  const renderClipTab = () => {
    if (!selection) {
      return (
        <div style={{ padding: 12, fontSize: 11.5, color: '#64748b' }}>
          Klicke in der Timeline auf einen Video-Clip, Audio-Clip, Übergang, Overlay oder eine Interaktionszone, um deren Eigenschaften zu bearbeiten.
        </div>
      );
    }

    if (selection.kind === 'visual') {
      const vc = project.manifest.timeline.visualTrack.find((c) => c.id === selection.id);
      if (!vc) return null;
      const fps = project.manifest.project.fps;
      const minClipDurUs = frameDurationUs(fps);
      return (
        <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 9, overflowY: 'auto' }}>
          <GroupTitle title={vc.kind === 'video' ? '2D-Video Clip' : '3DGS Segment'} />
          <div style={{ fontSize: 11.5, color: '#cbd5e1' }}>Asset: <strong>{vc.assetId}</strong></div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <FrameTimeField
              label="Start (s)"
              valueUs={vc.startUs}
              fps={fps}
              minUs={0}
              maxUs={Math.max(0, vc.endUs - minClipDurUs)}
              onChangeUs={(nextUs) =>
                commitProject((d) => {
                  const target = d.manifest.timeline.visualTrack.find((c) => c.id === vc.id);
                  if (target) target.startUs = Math.max(0, Math.min(target.endUs - minClipDurUs, nextUs));
                })
              }
            />
            <FrameTimeField
              label="Ende (s)"
              valueUs={vc.endUs}
              fps={fps}
              minUs={vc.startUs + minClipDurUs}
              onChangeUs={(nextUs) =>
                commitProject((d) => {
                  const target = d.manifest.timeline.visualTrack.find((c) => c.id === vc.id);
                  if (target) {
                    target.endUs = Math.max(target.startUs + minClipDurUs, nextUs);
                    d.manifest.project.durationUs = Math.max(d.manifest.project.durationUs, target.endUs);
                  }
                })
              }
            />
          </div>
          {vc.kind === 'video' && (
            <SliderField
              label={`k1-Radial-Entzerrung (${(vc.k1Undistort ?? 0).toFixed(3)})`}
              min={-0.3}
              max={0.3}
              step={0.005}
              value={vc.k1Undistort ?? 0}
              onStart={pushUndoSnapshot}
              onChange={(val) =>
                updateProjectSilent((d) => {
                  const target = d.manifest.timeline.visualTrack.find((c) => c.id === vc.id);
                  if (target) target.k1Undistort = val;
                })
              }
            />
          )}
          <button
            style={{ ...smallBtn, background: '#7f1d1d', borderColor: '#dc2626' }}
            onClick={() => {
              commitProject((d) => {
                d.manifest.timeline.visualTrack = d.manifest.timeline.visualTrack.filter((c) => c.id !== vc.id);
                d.manifest.timeline.transitions = d.manifest.timeline.transitions.filter(
                  (t) => t.fromClipId !== vc.id && t.toClipId !== vc.id,
                );
              });
              setSelection(null);
            }}
          >
            🗑 Clip aus Timeline löschen
          </button>
        </div>
      );
    }

    if (selection.kind === 'audio') {
      const ac = project.manifest.timeline.audioTrack.find((a) => a.id === selection.id);
      const asset = ac ? project.manifest.assets.audio[ac.assetId] : undefined;
      if (!ac || !asset) return null;
      return (
        <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 9, overflowY: 'auto' }}>
          <GroupTitle title="Audio-Clip" />
          <div style={{ fontSize: 11.5, color: '#cbd5e1' }}><strong>{asset.name ?? asset.id}</strong></div>
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            Kategorie (Dual-Audio-Verhalten)
            <select
              value={asset.category}
              onChange={(e) =>
                commitProject((d) => {
                  const a = d.manifest.assets.audio[asset.id];
                  if (a) a.category = e.target.value as AudioCategory;
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            >
              <option value="speech">Sprache (pausiert im Free Mode)</option>
              <option value="music">Musik (loopt + Auto-Ducking)</option>
              <option value="ambient">Atmo (loopt weiter)</option>
              <option value="sfx">SFX (einmalig)</option>
            </select>
          </label>
          <SliderField
            label={`Gain (${(ac.gainDb ?? 0).toFixed(1)} dB)`}
            min={-24}
            max={12}
            step={0.5}
            value={ac.gainDb ?? 0}
            onStart={pushUndoSnapshot}
            onChange={(val) =>
              updateProjectSilent((d) => {
                const t = d.manifest.timeline.audioTrack.find((x) => x.id === ac.id);
                if (t) t.gainDb = val;
              })
            }
          />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <FrameTimeField
              label="Fade-In (s)"
              valueUs={ac.fadeInUs ?? 0}
              fps={project.manifest.project.fps}
              minUs={0}
              onChangeUs={(nextUs) =>
                commitProject((d) => {
                  const t = d.manifest.timeline.audioTrack.find((x) => x.id === ac.id);
                  if (t) t.fadeInUs = Math.max(0, nextUs);
                })
              }
            />
            <FrameTimeField
              label="Fade-Out (s)"
              valueUs={ac.fadeOutUs ?? 0}
              fps={project.manifest.project.fps}
              minUs={0}
              onChangeUs={(nextUs) =>
                commitProject((d) => {
                  const t = d.manifest.timeline.audioTrack.find((x) => x.id === ac.id);
                  if (t) t.fadeOutUs = Math.max(0, nextUs);
                })
              }
            />
          </div>
          {asset.category === 'music' && (
            <SliderField
              label={`Auto-Ducking unter Sprache (${asset.duckingDbUnderSpeech ?? -12} dB)`}
              min={-24}
              max={0}
              step={1}
              value={asset.duckingDbUnderSpeech ?? -12}
              onStart={pushUndoSnapshot}
              onChange={(val) =>
                updateProjectSilent((d) => {
                  const a = d.manifest.assets.audio[asset.id];
                  if (a) a.duckingDbUnderSpeech = val;
                })
              }
            />
          )}
          <button
            style={{ ...smallBtn, background: '#7f1d1d', borderColor: '#dc2626' }}
            onClick={() => {
              commitProject((d) => {
                d.manifest.timeline.audioTrack = d.manifest.timeline.audioTrack.filter((x) => x.id !== ac.id);
              });
              setSelection(null);
            }}
          >
            🗑 Audio-Clip löschen
          </button>
        </div>
      );
    }

    if (selection.kind === 'transition') {
      const tr = project.manifest.timeline.transitions.find((t) => t.id === selection.id);
      if (!tr) return null;
      const sortedVisualClips = [...project.manifest.timeline.visualTrack].sort((a, b) => a.startUs - b.startUs);
      const fromClip = sortedVisualClips.find((c) => c.id === tr.fromClipId);
      const toClip = sortedVisualClips.find((c) => c.id === tr.toClipId);
      const videoClipId = fromClip?.kind === 'video' ? fromClip.id : toClip?.kind === 'video' ? toClip.id : undefined;
      const splatClipId = toClip?.kind === '3dgs' ? toClip.id : fromClip?.kind === '3dgs' ? fromClip.id : undefined;
      return (
        <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 9, overflowY: 'auto' }}>
          <GroupTitle title="Übergang (Transition)" />
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            Von-Clip
            <select
              value={tr.fromClipId}
              onChange={(e) =>
                commitProject((d) => {
                  const t = d.manifest.timeline.transitions.find((x) => x.id === tr.id);
                  if (t) t.fromClipId = e.target.value;
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            >
              {sortedVisualClips.map((c) => (
                <option key={c.id} value={c.id}>
                  {formatVisualClipOption(c, project.manifest.assets)}
                </option>
              ))}
            </select>
          </label>
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            Nach-Clip
            <select
              value={tr.toClipId}
              onChange={(e) =>
                commitProject((d) => {
                  const t = d.manifest.timeline.transitions.find((x) => x.id === tr.id);
                  if (t) t.toClipId = e.target.value;
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            >
              {sortedVisualClips
                .filter((c) => c.id !== tr.fromClipId)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {formatVisualClipOption(c, project.manifest.assets)}
                  </option>
                ))}
            </select>
          </label>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6 }}>
            <div style={{ flex: 1 }}>
              <FrameTimeField
                label="Start (s)"
                valueUs={tr.startUs}
                fps={project.manifest.project.fps}
                minUs={0}
                onChangeUs={(nextUs) =>
                  commitProject((d) => {
                    const t = d.manifest.timeline.transitions.find((x) => x.id === tr.id);
                    if (t) t.startUs = Math.max(0, nextUs);
                  })
                }
              />
            </div>
            <button
              style={{ ...smallBtn, height: 27, whiteSpace: 'nowrap' }}
              title="Start des Übergangs auf den Playhead setzen"
              onClick={() =>
                commitProject((d) => {
                  const t = d.manifest.timeline.transitions.find((x) => x.id === tr.id);
                  if (t) t.startUs = snapUsToFps(playheadUs, d.manifest.project.fps);
                })
              }
            >
              ↦ Playhead
            </button>
          </div>
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            Typ
            <select
              value={tr.type}
              onChange={(e) =>
                commitProject((d) => {
                  const t = d.manifest.timeline.transitions.find((x) => x.id === tr.id);
                  if (t) t.type = e.target.value as TransitionType;
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            >
              <option value="match-dissolve">Match-Dissolve (2D → 3D)</option>
              <option value="crossfade">Crossfade</option>
              <option value="fade-black">Fade über Schwarz</option>
              <option value="cut">Harter Schnitt</option>
            </select>
          </label>
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            3D-Partikel-Effekt
            <select
              value={tr.effect ?? 'dissolve'}
              onChange={(e) =>
                commitProject((d) => {
                  const t = d.manifest.timeline.transitions.find((x) => x.id === tr.id);
                  if (t) t.effect = e.target.value as SplatTransitionEffect;
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            >
              {SPLAT_TRANSITION_EFFECT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            Blendenkurve
            <select
              value={tr.curve}
              onChange={(e) =>
                commitProject((d) => {
                  const t = d.manifest.timeline.transitions.find((x) => x.id === tr.id);
                  if (t) t.curve = e.target.value as TransitionCurve;
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            >
              <option value="smoothstep">Smoothstep (Standard)</option>
              <option value="ease-in-out">Ease-In-Out</option>
              <option value="linear">Linear</option>
            </select>
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <FrameTimeField
              label="Dauer (s)"
              valueUs={tr.durationUs}
              fps={project.manifest.project.fps}
              minUs={frameDurationUs(project.manifest.project.fps)}
              onChangeUs={(nextUs) =>
                commitProject((d) => {
                  const t = d.manifest.timeline.transitions.find((x) => x.id === tr.id);
                  if (t) t.durationUs = snapDurationUsToFps(nextUs, d.manifest.project.fps, 1);
                })
              }
            />
            <FrameTimeField
              label="Kamera-Hold (s)"
              valueUs={tr.cameraMoveDelayUs ?? 0}
              fps={project.manifest.project.fps}
              minUs={0}
              onChangeUs={(nextUs) =>
                commitProject((d) => {
                  const t = d.manifest.timeline.transitions.find((x) => x.id === tr.id);
                  if (t) t.cameraMoveDelayUs = Math.max(0, nextUs);
                })
              }
            />
          </div>
          <button
            onClick={() =>
              setMatchCutModalOpen(true, {
                transitionId: tr.id,
                videoClipId,
                splatClipId,
              })
            }
            style={{ ...smallBtn, background: '#ff6b00', borderColor: 'transparent', fontWeight: 700 }}
          >
            ⊕ Im Match-Cut-Werkzeug öffnen
          </button>
          <button
            style={{ ...smallBtn, background: '#7f1d1d', borderColor: '#dc2626' }}
            onClick={() => {
              commitProject((d) => {
                d.manifest.timeline.transitions = d.manifest.timeline.transitions.filter((x) => x.id !== tr.id);
              });
              setSelection(null);
            }}
          >
            🗑 Übergang löschen
          </button>
        </div>
      );
    }

    if (selection.kind === 'zone') {
      const iz = project.manifest.timeline.interactionZones.find((z) => z.id === selection.id);
      if (!iz) return null;
      return (
        <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 9, overflowY: 'auto' }}>
          <GroupTitle title="Interaktionszone (Free Mode)" />
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: '#e2e8f0' }}>
            <input
              type="checkbox"
              checked={iz.freeModeAllowed}
              onChange={(e) =>
                commitProject((d) => {
                  const z = d.manifest.timeline.interactionZones.find((x) => x.id === iz.id);
                  if (z) z.freeModeAllowed = e.target.checked;
                })
              }
            />
            Free Mode (freies Erkunden) erlauben
          </label>
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            Zeitmodell im Free Mode
            <select
              value={iz.clockBehavior}
              onChange={(e) =>
                commitProject((d) => {
                  const z = d.manifest.timeline.interactionZones.find((x) => x.id === iz.id);
                  if (z) z.clockBehavior = e.target.value as ClockBehavior;
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            >
              <option value="pause">Pausieren (Standard – Atmo läuft weiter)</option>
              <option value="continue">Weiterlaufen (Audio & Zeit laufen weiter)</option>
              <option value="waypoint">Haltepunkt (pausiert am Zonenende)</option>
            </select>
          </label>
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            Navigationsmodus
            <select
              value={iz.navigationMode}
              onChange={(e) =>
                commitProject((d) => {
                  const z = d.manifest.timeline.interactionZones.find((x) => x.id === iz.id);
                  if (z) z.navigationMode = e.target.value as NavigationMode;
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            >
              <option value="walk">Gehen (WASD + Doppeltipp)</option>
              <option value="click">Klick-Navigation (Einzelklick geht)</option>
              <option value="orbit">Orbit (um Ziel kreisen)</option>
              <option value="look">Nur Umsehen (fester Standpunkt)</option>
            </select>
          </label>
          <FrameTimeField
            label="Auto-Rückkehr nach Inaktivität (s, 0=Aus)"
            valueUs={iz.autoReturnAfterInactivityUs}
            fps={project.manifest.project.fps}
            minUs={0}
            onChangeUs={(nextUs) =>
              commitProject((d) => {
                const z = d.manifest.timeline.interactionZones.find((x) => x.id === iz.id);
                if (z) z.autoReturnAfterInactivityUs = Math.max(0, nextUs);
              })
            }
          />
          <button
            style={{ ...smallBtn, background: '#7f1d1d', borderColor: '#dc2626' }}
            onClick={() => {
              commitProject((d) => {
                d.manifest.timeline.interactionZones = d.manifest.timeline.interactionZones.filter((x) => x.id !== iz.id);
              });
              setSelection(null);
            }}
          >
            🗑 Zone löschen
          </button>
        </div>
      );
    }

    if (selection.kind === 'overlay') {
      const ov = (project.manifest.timeline.overlayTrack ?? []).find((o) => o.id === selection.id);
      if (!ov) return null;
      return (
        <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 9, overflowY: 'auto' }}>
          <GroupTitle title="V2 Bauchbinde / Overlay" />
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            Titel
            <input
              value={ov.title}
              onChange={(e) =>
                commitProject((d) => {
                  const o = d.manifest.timeline.overlayTrack?.find((x) => x.id === ov.id);
                  if (o) o.title = e.target.value;
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            />
          </label>
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            Untertitel
            <input
              value={ov.subtitle ?? ''}
              onChange={(e) =>
                commitProject((d) => {
                  const o = d.manifest.timeline.overlayTrack?.find((x) => x.id === ov.id);
                  if (o) o.subtitle = e.target.value;
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            />
          </label>
          <label style={{ fontSize: 10.5, color: '#94a3b8' }}>
            Position
            <select
              value={ov.position ?? 'bottom-left'}
              onChange={(e) =>
                commitProject((d) => {
                  const o = d.manifest.timeline.overlayTrack?.find((x) => x.id === ov.id);
                  if (o) o.position = e.target.value as 'bottom-left' | 'bottom-center' | 'top-left';
                })
              }
              style={{ ...inputStyle, marginTop: 3 }}
            >
              <option value="bottom-left">Unten links</option>
              <option value="bottom-center">Unten mittig</option>
              <option value="top-left">Oben links</option>
            </select>
          </label>
          <button
            style={{ ...smallBtn, background: '#7f1d1d', borderColor: '#dc2626' }}
            onClick={() => {
              commitProject((d) => {
                d.manifest.timeline.overlayTrack = (d.manifest.timeline.overlayTrack ?? []).filter((x) => x.id !== ov.id);
              });
              setSelection(null);
            }}
          >
            🗑 Overlay löschen
          </button>
        </div>
      );
    }

    return null;
  };

  return (
    <div style={panelStyle}>
      <div style={{ display: 'flex', borderBottom: '1px solid #1e293b', flexShrink: 0 }}>
        <button onClick={() => setTab('camera')} style={tabBtnStyle(tab === 'camera')}>
          Kamera
        </button>
        <button onClick={() => setTab('clip')} style={tabBtnStyle(tab === 'clip')}>
          Clip / Zone
        </button>
        <button onClick={() => setTab('hotspots')} style={tabBtnStyle(tab === 'hotspots')}>
          Hotspots ({hotspots.length})
        </button>
      </div>

      {tab === 'camera' && renderCameraTab()}
      {tab === 'clip' && renderClipTab()}
      {tab === 'hotspots' && (
        <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 8, overflowY: 'auto' }}>
          <button
            style={{ ...smallBtn, background: '#22c55e', color: '#052e16', fontWeight: 700 }}
            disabled={!clip}
            onClick={() => {
              if (!clip) return;
              const p = frame.cameraPose?.pos ?? [0, 1.4, 0];
              commitProject((d) => {
                d.manifest.spatialInteraction.hotspots = d.manifest.spatialInteraction.hotspots ?? [];
                d.manifest.spatialInteraction.hotspots.push({
                  id: `hs_${Date.now()}`,
                  splatId: clip.assetId,
                  position: [Number(p[0].toFixed(2)), Number((p[1] - 0.15).toFixed(2)), Number((p[2] - 1.5).toFixed(2))],
                  title: 'Neuer Info-Hotspot',
                  body: 'Geprüfte Raumdaten: z. B. Deckenhöhe 4,2 m, 32A Starkstrom.',
                  facts: ['Geprüftes Maßblatt hinterlegt'],
                  visibleInGuided: true,
                  visibleInFree: true,
                  action: { type: 'openUrl', label: 'Raum anfragen', url: '#kontakt' },
                });
              });
            }}
          >
            + Hotspot vor Kamera setzen
          </button>

          {hotspots.map((hs, idx) => (
            <div key={hs.id} style={{ background: '#131b2e', border: '1px solid #243047', borderRadius: 7, padding: 8, display: 'flex', flexDirection: 'column', gap: 5 }}>
              <input
                value={hs.title}
                onChange={(e) =>
                  commitProject((d) => {
                    const target = d.manifest.spatialInteraction.hotspots?.[idx];
                    if (target) target.title = e.target.value;
                  })
                }
                style={inputStyle}
                placeholder="Titel"
              />
              <textarea
                rows={2}
                value={hs.body}
                onChange={(e) =>
                  commitProject((d) => {
                    const target = d.manifest.spatialInteraction.hotspots?.[idx];
                    if (target) target.body = e.target.value;
                  })
                }
                style={inputStyle}
                placeholder="Beschreibung"
              />
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 4 }}>
                {(['X', 'Y', 'Z'] as const).map((ax, axisIdx) => (
                  <NumField
                    key={ax}
                    label={ax}
                    value={Number(hs.position[axisIdx].toFixed(2))}
                    step={0.1}
                    onChange={(v) =>
                      commitProject((d) => {
                        const target = d.manifest.spatialInteraction.hotspots?.[idx];
                        if (target) target.position[axisIdx] = v;
                      })
                    }
                  />
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8, fontSize: 10.5, color: '#cbd5e1' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={hs.visibleInGuided}
                    onChange={(e) =>
                      commitProject((d) => {
                        const target = d.manifest.spatialInteraction.hotspots?.[idx];
                        if (target) target.visibleInGuided = e.target.checked;
                      })
                    }
                  />
                  In Tour
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={hs.visibleInFree}
                    onChange={(e) =>
                      commitProject((d) => {
                        const target = d.manifest.spatialInteraction.hotspots?.[idx];
                        if (target) target.visibleInFree = e.target.checked;
                      })
                    }
                  />
                  Im Free Mode
                </label>
              </div>
              <div style={{ display: 'flex', gap: 5 }}>
                <select
                  value={hs.action?.type ?? 'openUrl'}
                  onChange={(e) =>
                    commitProject((d) => {
                      const target = d.manifest.spatialInteraction.hotspots?.[idx];
                      if (!target) return;
                      const t = e.target.value as 'openUrl' | 'gotoChapter';
                      target.action =
                        t === 'gotoChapter'
                          ? { type: 'gotoChapter', label: 'Zu Kapitel springen', chapterId: chapters[0]?.id }
                          : { type: 'openUrl', label: 'Raum anfragen', url: '#kontakt' };
                    })
                  }
                  style={{ ...inputStyle, flex: 1 }}
                >
                  <option value="openUrl">CTA: Link öffnen</option>
                  <option value="gotoChapter">CTA: Zu Kapitel</option>
                </select>
                <button
                  style={smallBtn}
                  onClick={() =>
                    commitProject((d) => {
                      d.manifest.spatialInteraction.hotspots?.splice(idx, 1);
                    })
                  }
                >
                  🗑
                </button>
              </div>
              {hs.action?.type === 'openUrl' && (
                <input
                  value={hs.action.url ?? ''}
                  onChange={(e) =>
                    commitProject((d) => {
                      const target = d.manifest.spatialInteraction.hotspots?.[idx];
                      if (target?.action) target.action.url = e.target.value;
                    })
                  }
                  style={inputStyle}
                  placeholder="https://... oder #kontakt"
                />
              )}
              {hs.action?.type === 'gotoChapter' && (
                <select
                  value={hs.action.chapterId ?? ''}
                  onChange={(e) =>
                    commitProject((d) => {
                      const target = d.manifest.spatialInteraction.hotspots?.[idx];
                      if (target?.action) target.action.chapterId = e.target.value;
                    })
                  }
                  style={inputStyle}
                >
                  {chapters.map((ch) => (
                    <option key={ch.id} value={ch.id}>{ch.title}</option>
                  ))}
                </select>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const GroupTitle: React.FC<{ title: string }> = ({ title }) => (
  <div style={{ fontSize: 10.5, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', marginTop: 2 }}>
    {title}
  </div>
);

const NumField: React.FC<{ label: string; value: number; step: number; onChange: (v: number) => void }> = ({
  label,
  value,
  step,
  onChange,
}) => (
  <label style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 10.5, color: '#94a3b8' }}>
    {label}
    <input
      type="number"
      step={step}
      value={value}
      onChange={(e) => {
        const n = Number(e.target.value);
        if (Number.isFinite(n)) onChange(n);
      }}
      style={inputStyle}
    />
  </label>
);

const FrameTimeField: React.FC<{
  label: string;
  valueUs: TimeUs;
  fps: TimelineFps;
  minUs?: TimeUs;
  maxUs?: TimeUs;
  onChangeUs: (nextUs: TimeUs) => void;
}> = ({ label, valueUs, fps, minUs = 0, maxUs, onChangeUs }) => {
  const snappedUs = snapUsToFps(valueUs, fps);
  const frames = usToFrames(snappedUs, fps);
  const decimals = fps === 25 || fps === 50 ? 2 : 3;
  const frameStepSec = Number((1 / fps).toFixed(4));
  const minSec = Number(usToSec(minUs).toFixed(decimals));
  const maxSec = maxUs !== undefined ? Number(usToSec(maxUs).toFixed(decimals)) : undefined;

  const commitUs = (rawUs: TimeUs) => {
    let next = snapUsToFps(rawUs, fps);
    if (next < minUs) next = snapUsToFps(minUs, fps);
    if (maxUs !== undefined && next > maxUs) next = snapUsToFps(maxUs, fps);
    onChangeUs(next);
  };

  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 10.5, color: '#94a3b8' }}>
      <span>
        {label}{' '}
        <span style={{ color: '#64748b', fontFamily: 'monospace' }}>({frames}f)</span>
      </span>
      <input
        type="number"
        step={frameStepSec}
        min={minSec}
        max={maxSec}
        value={Number(usToSec(snappedUs).toFixed(decimals))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const deltaFrames = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? fps : 1);
            commitUs(framesToUs(frames + deltaFrames, fps));
          }
        }}
        onChange={(e) => {
          const n = Number(e.target.value);
          if (Number.isFinite(n)) commitUs(secToUs(n));
        }}
        style={inputStyle}
      />
    </label>
  );
};

const SliderField: React.FC<{
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onStart?: () => void;
  onChange: (v: number) => void;
}> = ({ label, min, max, step, value, onStart, onChange }) => (
  <label style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11, color: '#cbd5e1' }}>
    <span>{label}</span>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onPointerDown={() => onStart?.()}
      onChange={(e) => onChange(Number(e.target.value))}
    />
  </label>
);

const panelStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  minHeight: 0,
  overflow: 'hidden',
  background: '#0b101b',
};

const inputStyle: React.CSSProperties = {
  background: '#131b2e',
  color: '#f8fafc',
  border: '1px solid #243047',
  borderRadius: 5,
  padding: '4px 6px',
  fontSize: 11.5,
  width: '100%',
};

const smallBtn: React.CSSProperties = {
  background: '#1e293b',
  color: '#f8fafc',
  border: '1px solid #334155',
  borderRadius: 5,
  padding: '4px 8px',
  fontSize: 11,
  cursor: 'pointer',
};

function tabBtnStyle(active: boolean): React.CSSProperties {
  return {
    flex: 1,
    background: active ? '#131b2e' : 'transparent',
    color: active ? '#f8fafc' : '#64748b',
    border: 'none',
    borderBottom: active ? '2px solid #ff6b00' : '2px solid transparent',
    padding: '8px 4px',
    fontSize: 11,
    fontWeight: 700,
    cursor: 'pointer',
  };
}
