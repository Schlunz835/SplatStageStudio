import {
  COLMAP_TO_GL_MAT4,
  DEFAULT_COLOR_MATCH,
  SCHEMA_VERSION,
  eulerDegToQuat,
  lookAtQuat,
  secToUs,
  type SprojProject,
} from '@splatstage/core';
import type { LocalAssetRecord } from '../store/projectStore';

/**
 * Generates a small uncompressed PCM WAV audio file in memory (e.g. ambient pad or speech cue)
 * so the dual-audio mixer (`speech` + `music`) works immediately without external test files.
 */
export function generateSyntheticWav(durationSec: number, freqHz: number, gain = 0.08): Uint8Array {
  const sampleRate = 22050;
  const numSamples = Math.floor(durationSec * sampleRate);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, t * 4) * Math.min(1, (durationSec - t) * 4);
    const val = (Math.sin(2 * Math.PI * freqHz * t) + 0.45 * Math.sin(2 * Math.PI * freqHz * 1.5 * t)) * gain * env;
    view.setInt16(44 + i * 2, Math.max(-32767, Math.min(32767, Math.round(val * 32767))), true);
  }
  return new Uint8Array(buffer);
}

/**
 * Generates a short synthetic 2D interview video clip showing a host silhouette & room perspective grid
 * so the user can immediately test the 2D -> 3D Match-Cut workflow before shooting real footage.
 */
export async function generateSyntheticInterviewVideo(
  durationSec = 3.2,
): Promise<{ bytes: Uint8Array; mime: 'video/webm' | 'video/mp4'; ext: 'webm' | 'mp4' } | null> {
  if (typeof MediaRecorder === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const candidates: Array<{ mime: string; outMime: 'video/webm' | 'video/mp4'; ext: 'webm' | 'mp4' }> = [
    { mime: 'video/webm;codecs=vp8', outMime: 'video/webm', ext: 'webm' },
    { mime: 'video/webm', outMime: 'video/webm', ext: 'webm' },
    { mime: 'video/mp4', outMime: 'video/mp4', ext: 'mp4' },
  ];
  const picked = candidates.find((c) => MediaRecorder.isTypeSupported(c.mime));
  if (!picked) return null;

  const stream = canvas.captureStream(25);
  const recorder = new MediaRecorder(stream, { mimeType: picked.mime, videoBitsPerSecond: 1_200_000 });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  const done = new Promise<Uint8Array>((resolve) => {
    recorder.onstop = async () => {
      const blob = new Blob(chunks, { type: picked.outMime });
      resolve(new Uint8Array(await blob.arrayBuffer()));
    };
  });

  recorder.start(150);
  const start = performance.now();
  const totalMs = durationSec * 1000;

  while (performance.now() - start < totalMs) {
    const elapsed = (performance.now() - start) / 1000;
    const grad = ctx.createLinearGradient(0, 0, 0, 360);
    grad.addColorStop(0, '#0f172a');
    grad.addColorStop(1, '#1e293b');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 640, 360);

    // Architectural room perspective grid (clear corners for PnP test picking)
    ctx.strokeStyle = 'rgba(148,163,184,0.34)';
    ctx.lineWidth = 2;
    ctx.strokeRect(110, 50, 420, 240);
    ctx.beginPath();
    ctx.moveTo(0, 0); ctx.lineTo(110, 50);
    ctx.moveTo(640, 0); ctx.lineTo(530, 50);
    ctx.moveTo(0, 360); ctx.lineTo(110, 290);
    ctx.moveTo(640, 360); ctx.lineTo(530, 290);
    ctx.stroke();

    // Host / speaker silhouette (disappears during Match-Dissolve)
    const bob = Math.sin(elapsed * 4) * 2.5;
    ctx.fillStyle = '#ff6b00';
    ctx.beginPath();
    ctx.arc(320, 140 + bob, 30, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(274, 178 + bob, 92, 152, 22);
    ctx.fill();

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 15px sans-serif';
    ctx.fillText(`TEST-INTERVIEW (2D) · ${elapsed.toFixed(1)}s`, 22, 32);
    ctx.font = '12.5px sans-serif';
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('Moderator blendet beim Match-Cut nahtlos in den 3D-Splat über', 22, 52);

    await new Promise((r) => setTimeout(r, 40));
  }

  recorder.stop();
  stream.getTracks().forEach((t) => t.stop());
  const bytes = await done;
  return { bytes, mime: picked.outMime, ext: picked.ext };
}

export async function buildDemoAssetRegistry(): Promise<{
  registry: Record<string, LocalAssetRecord>;
  hasVideo: boolean;
  videoMime: 'video/webm' | 'video/mp4';
  videoPath: string;
}> {
  const videoRes = await generateSyntheticInterviewVideo(3.2);
  const speechWav = generateSyntheticWav(10.0, 320, 0.05);
  const musicWav = generateSyntheticWav(20.0, 220, 0.04);

  const videoPath = videoRes ? `video/intro_interview.${videoRes.ext}` : 'video/intro_interview.webm';

  const registry: Record<string, LocalAssetRecord> = {
    'splats/demo/scene.spz': {
      logicalPath: 'splats/demo/scene.spz',
      name: 'scene.spz',
      url: '/sample-assets/demo/scene.spz',
    },
    'audio/narration_de.wav': {
      logicalPath: 'audio/narration_de.wav',
      name: 'narration_de.wav',
      url: URL.createObjectURL(new Blob([speechWav.buffer as ArrayBuffer], { type: 'audio/wav' })),
      bytes: speechWav,
    },
    'audio/ambient_loop.wav': {
      logicalPath: 'audio/ambient_loop.wav',
      name: 'ambient_loop.wav',
      url: URL.createObjectURL(new Blob([musicWav.buffer as ArrayBuffer], { type: 'audio/wav' })),
      bytes: musicWav,
    },
  };

  if (videoRes) {
    registry[videoPath] = {
      logicalPath: videoPath,
      name: `intro_interview.${videoRes.ext}`,
      url: URL.createObjectURL(new Blob([videoRes.bytes.buffer as ArrayBuffer], { type: videoRes.mime })),
      bytes: videoRes.bytes,
    };
  }

  return {
    registry,
    hasVideo: Boolean(videoRes),
    videoMime: videoRes?.mime ?? 'video/webm',
    videoPath,
  };
}

export function buildDemoProjectTemplate(
  hasVideo: boolean,
  videoPath = 'video/intro_interview.webm',
  videoMime: 'video/webm' | 'video/mp4' = 'video/webm',
): SprojProject {
  const startSec = hasVideo ? 2.2 : 0;
  const videoEndSec = 3.2;
  const totalSec = hasVideo ? 20 : 18;

  return {
    projectFileVersion: SCHEMA_VERSION,
    privacyChecklistConfirmed: true,
    sourcePaths: {},
    updatedAt: new Date().toISOString(),
    manifest: {
      schemaVersion: SCHEMA_VERSION,
      project: {
        id: 'demo_tour',
        title: 'Demo-Tour – Hybrid 2D/3DGS',
        createdAt: new Date().toISOString(),
        generator: 'SplatStage Studio 1.0.0',
        durationUs: secToUs(totalSec),
        fps: 30,
        aspectRatio: '16:9',
        coordinateSystem: { handedness: 'right', up: '+Y', unit: 'meters' },
        defaultLanguage: 'de',
        availableLanguages: ['de'],
        branding: {
          primaryColor: '#FF6B00',
          contactCta: { label: 'Besichtigung anfragen', url: '#kontakt' },
        },
      },
      exportProfile: {
        name: 'standard',
        targetFps: 30,
        liteBudgetSplats: 400_000,
        highBudgetSplats: 1_200_000,
      },
      assets: {
        videos: hasVideo
          ? {
              vid_intro: {
                id: 'vid_intro',
                name: 'Interview_Demo_Test',
                src: videoPath,
                mime: videoMime,
                durationUs: secToUs(videoEndSec),
                width: 640,
                height: 360,
                fps: 25,
                undistorted: true,
              },
            }
          : {},
        audio: {
          aud_speech: {
            id: 'aud_speech',
            name: 'Sprecher_Test.wav',
            src: 'audio/narration_de.wav',
            mime: 'audio/wav',
            category: 'speech',
            durationUs: secToUs(10),
            language: 'de',
            loudnessLufs: -16,
            sentenceBoundariesUs: [secToUs(0), secToUs(3.0), secToUs(6.5), secToUs(9.5)],
          },
          aud_music: {
            id: 'aud_music',
            name: 'Ambient_Loop.wav',
            src: 'audio/ambient_loop.wav',
            mime: 'audio/wav',
            category: 'music',
            durationUs: secToUs(20),
            loopRangeUs: [0, secToUs(20)],
            duckingDbUnderSpeech: -12,
          },
        },
        splats: {
          splat_demo: {
            id: 'splat_demo',
            name: 'Demo-Szene (scene.spz)',
            format: 'spz',
            // Upright COLMAP -> OpenGL (+Y up, floor at Y = 0)
            alignmentMatrix4x4: [...COLMAP_TO_GL_MAT4],
            lods: {
              lite: { src: 'splats/demo/scene.spz', splatCount: 600_000, shDegree: 0 },
              high: { src: 'splats/demo/scene.spz', splatCount: 1_600_000, shDegree: 1 },
            },
            variants: ['default'],
            minimapWorldRect: { minX: -5, minZ: -9.5, maxX: 5.5, maxZ: 4.5 },
            heightSliceY: 2.3,
          },
        },
        fallbackVideos: {},
        posters: {},
        subtitles: {
          de: {
            language: 'de',
            label: 'Deutsch',
            src: 'subtitles/de.vtt',
            cues: [
              {
                startUs: secToUs(0.3),
                endUs: secToUs(3.2),
                text: 'Willkommen in der interaktiven Raumtour – gleich öffnet sich die 3D-Szene.',
              },
              {
                startUs: secToUs(4.0),
                endUs: secToUs(11.0),
                text: 'Klicken oder ziehen Sie jederzeit ins Bild, um sich frei in der 3D-Szene umzusehen.',
              },
            ],
          },
        },
      },
      timeline: {
        chapters: [
          { id: 'ch_intro', title: 'Begrüßung', timeUs: 0, is3D: false },
          { id: 'ch_room', title: 'Eingang 3D', timeUs: secToUs(startSec), is3D: true },
          { id: 'ch_training', title: 'Hauptbereich', timeUs: secToUs(startSec + 6.5), is3D: true },
        ],
        visualTrack: [
          ...(hasVideo
            ? [
                {
                  id: 'clip_intro',
                  kind: 'video' as const,
                  assetId: 'vid_intro',
                  startUs: 0,
                  endUs: secToUs(videoEndSec),
                },
              ]
            : []),
          {
            id: 'seg_demo',
            kind: '3dgs',
            assetId: 'splat_demo',
            variant: 'default',
            startUs: secToUs(startSec),
            endUs: secToUs(totalSec),
            colorMatch: { ...DEFAULT_COLOR_MATCH },
            cameraPath: {
              positionInterpolation: 'catmull-rom-centripetal',
              rotationInterpolation: 'squad',
              constantSpeed: true,
              keyframes: [
                {
                  id: 'kf_0',
                  tRelUs: 0,
                  pos: [1.4, 1.55, 1.8],
                  rotQuat: lookAtQuat([1.4, 1.55, 1.8], [-1.1, 1.3, -3.8]),
                  fovVerticalDeg: 58,
                  sensorWidthMm: 36,
                  focalMm: 18,
                  isMatchCut: true,
                },
                {
                  id: 'kf_1',
                  tRelUs: secToUs(5.5),
                  pos: [0.6, 1.55, -0.8],
                  rotQuat: lookAtQuat([0.6, 1.55, -0.8], [-2.0, 1.25, -5.2]),
                  fovVerticalDeg: 58,
                  sensorWidthMm: 36,
                  focalMm: 18,
                },
                {
                  id: 'kf_2',
                  tRelUs: secToUs(11.0),
                  pos: [-0.6, 1.55, -2.9],
                  rotQuat: lookAtQuat([-0.6, 1.55, -2.9], [-1.6, 1.35, -7.8]),
                  fovVerticalDeg: 55,
                  sensorWidthMm: 36,
                  focalMm: 19,
                },
                {
                  id: 'kf_3',
                  tRelUs: secToUs(16.5),
                  pos: [1.9, 1.65, -4.4],
                  rotQuat: lookAtQuat([1.9, 1.65, -4.4], [-0.8, 1.25, -0.8]),
                  fovVerticalDeg: 58,
                  sensorWidthMm: 36,
                  focalMm: 18,
                },
              ],
            },
          },
        ],
        overlayTrack: [
          {
            id: 'ov_1',
            title: 'Demo-Raum · 3DGS-Szene',
            subtitle: 'Interaktive Hybrid-Tour (2D-Video + 3DGS)',
            startUs: secToUs(0.4),
            endUs: secToUs(3.2),
            position: 'bottom-left',
          },
        ],
        transitions: hasVideo
          ? [
              {
                id: 'tr_match_01',
                type: 'match-dissolve',
                fromClipId: 'clip_intro',
                toClipId: 'seg_demo',
                startUs: secToUs(startSec),
                durationUs: secToUs(1.0),
                curve: 'smoothstep',
                cameraMoveDelayUs: secToUs(0.8),
                frameOpenAfterUs: secToUs(0.5),
                matchErrorPx: 1.2,
                matchCalibrated: true,
              },
            ]
          : [],
        audioTrack: [
          {
            id: 'ac_speech',
            assetId: 'aud_speech',
            startUs: secToUs(0.4),
            endUs: secToUs(10.4),
            fadeInUs: secToUs(0.2),
            fadeOutUs: secToUs(0.2),
          },
          {
            id: 'ac_music',
            assetId: 'aud_music',
            startUs: 0,
            endUs: secToUs(totalSec),
            fadeInUs: secToUs(0.5),
          },
        ],
        interactionZones: [
          {
            id: 'iz_main',
            segmentId: 'seg_demo',
            startUs: secToUs(startSec + 1.0),
            endUs: secToUs(totalSec),
            freeModeAllowed: true,
            clockBehavior: 'pause',
            navigationMode: 'walk',
            autoReturnAfterInactivityUs: secToUs(15),
            walkableAreaId: 'wa_main',
          },
        ],
      },
      spatialInteraction: {
        walkableAreas: [
          {
            id: 'wa_main',
            splatId: 'splat_demo',
            defaultEyeHeightM: 1.55,
            minHeightM: 1.05,
            maxHeightM: 2.4,
            pitchLimitDeg: [-55, 50],
            outerPolygonXZ: [
              [-4.2, -8.5],
              [4.5, -8.5],
              [4.5, 3.2],
              [-4.2, 3.2],
            ],
            holesXZ: [],
          },
        ],
        hotspots: [
          {
            id: 'hs_demo_1',
            splatId: 'splat_demo',
            position: [-1.1, 1.4, -3.8],
            title: 'Hauptbereich',
            body: 'Beispiel-Hotspot mit geprüften Flächendaten und direktem Buchungs-CTA.',
            facts: ['Boden eben (Y = 0 m)', 'Frei begehbar in 3D'],
            visibleInGuided: true,
            visibleInFree: true,
            action: { type: 'openUrl', label: 'Raum anfragen', url: '#anfrage' },
          },
        ],
        pointsOfInterest: [
          {
            id: 'poi_center',
            title: 'Raummitte',
            splatId: 'splat_demo',
            position: [0.6, 1.55, -0.8],
            rotationQuat: eulerDegToQuat(0, 0, 0),
            focalMm: 18,
          },
        ],
      },
    },
  };
}
