import {
  COLMAP_TO_GL_MAT4,
  SCHEMA_VERSION,
  lookAtQuat,
  secToUs,
  type SpvManifest,
} from '@splatstage/core';
import { registerSplatStageElement, type SplatStagePlayerElement } from '@splatstage/player';

registerSplatStageElement();

const player = document.getElementById('player') as SplatStagePlayerElement;
const fileInput = document.getElementById('file-input') as HTMLInputElement;
const dropZone = document.getElementById('drop-zone') as HTMLDivElement;
const btnDemo = document.getElementById('btn-demo') as HTMLButtonElement;
const rendererSel = document.getElementById('renderer-sel') as HTMLSelectElement;

function loadSampleDemo(): void {
  const manifest: SpvManifest = {
    schemaVersion: SCHEMA_VERSION,
    project: {
      id: 'sample_player_demo',
      title: 'SplatStage Web-Player Demo',
      durationUs: secToUs(18),
      fps: 30,
      aspectRatio: '16:9',
      coordinateSystem: { handedness: 'right', up: '+Y', unit: 'meters' },
      defaultLanguage: 'de',
      branding: { primaryColor: '#FF6B00' },
    },
    exportProfile: {
      name: 'standard',
      targetFps: 30,
      liteBudgetSplats: 500_000,
      highBudgetSplats: 1_500_000,
    },
    assets: {
      videos: {},
      audio: {},
      splats: {
        demo_scene: {
          id: 'demo_scene',
          name: 'Demo-Szene',
          format: 'spz',
          alignmentMatrix4x4: [...COLMAP_TO_GL_MAT4],
          lods: {
            lite: { src: '/sample-assets/demo/scene.spz', splatCount: 600_000, shDegree: 0 },
            high: { src: '/sample-assets/demo/scene.spz', splatCount: 1_600_000, shDegree: 1 },
          },
          variants: ['default'],
          minimapWorldRect: { minX: -5, minZ: -9.5, maxX: 5.5, maxZ: 4.5 },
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
              startUs: secToUs(0.5),
              endUs: secToUs(6.0),
              text: 'Willkommen in der 3D-Raumtour – ziehen Sie jederzeit ins Bild zum freien Umsehen.',
            },
            {
              startUs: secToUs(7.0),
              endUs: secToUs(14.0),
              text: 'Nutzen Sie WASD, Doppeltipp oder den Grundriss, um sich frei im Raum zu bewegen.',
            },
          ],
        },
      },
    },
    timeline: {
      chapters: [
        { id: 'ch_1', title: 'Eingang', timeUs: 0, is3D: true },
        { id: 'ch_2', title: 'Hauptbereich', timeUs: secToUs(6), is3D: true },
        { id: 'ch_3', title: 'Rückblick', timeUs: secToUs(12), is3D: true },
      ],
      visualTrack: [
        {
          id: 'seg_1',
          kind: '3dgs',
          assetId: 'demo_scene',
          startUs: 0,
          endUs: secToUs(18),
          cameraPath: {
            positionInterpolation: 'catmull-rom-centripetal',
            rotationInterpolation: 'squad',
            constantSpeed: true,
            keyframes: [
              {
                tRelUs: 0,
                pos: [1.4, 1.55, 1.8],
                rotQuat: lookAtQuat([1.4, 1.55, 1.8], [-1.1, 1.3, -3.8]),
                fovVerticalDeg: 58,
                sensorWidthMm: 36,
                focalMm: 18,
              },
              {
                tRelUs: secToUs(6),
                pos: [0.6, 1.55, -0.8],
                rotQuat: lookAtQuat([0.6, 1.55, -0.8], [-2.0, 1.25, -5.2]),
                fovVerticalDeg: 58,
                sensorWidthMm: 36,
                focalMm: 18,
              },
              {
                tRelUs: secToUs(12),
                pos: [-0.6, 1.55, -2.9],
                rotQuat: lookAtQuat([-0.6, 1.55, -2.9], [-1.6, 1.35, -7.8]),
                fovVerticalDeg: 55,
                sensorWidthMm: 36,
                focalMm: 19,
              },
              {
                tRelUs: secToUs(18),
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
          title: 'SplatStage Demo · Interaktive 3DGS-Tour',
          subtitle: 'Klicken & ziehen zum freien Umsehen · R = Zurück zur Tour',
          startUs: secToUs(0.5),
          endUs: secToUs(5.5),
          position: 'bottom-left',
        },
      ],
      transitions: [],
      audioTrack: [],
      interactionZones: [
        {
          id: 'iz_1',
          segmentId: 'seg_1',
          startUs: 0,
          endUs: secToUs(18),
          freeModeAllowed: true,
          clockBehavior: 'pause',
          navigationMode: 'walk',
          autoReturnAfterInactivityUs: secToUs(15),
          walkableAreaId: 'wa_1',
        },
      ],
    },
    spatialInteraction: {
      walkableAreas: [
        {
          id: 'wa_1',
          splatId: 'demo_scene',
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
          id: 'hs_stage',
          splatId: 'demo_scene',
          position: [-1.1, 1.4, -3.8],
          title: 'Hauptbereich',
          body: 'Zentrale Beispiel-Ansicht der interaktiven 3DGS-Demo.',
          facts: ['Frei begehbar in 3D', 'Maßband zur Orientierung aktivierbar'],
          visibleInGuided: true,
          visibleInFree: true,
          action: { type: 'gotoChapter', label: 'Zum Hauptbereich springen', chapterId: 'ch_2' },
        },
      ],
    },
  };

  void player.loadManifest(manifest);
}

btnDemo.addEventListener('click', loadSampleDemo);

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void player.loadFile(file);
});

dropZone.addEventListener('dragover', (e) => e.preventDefault());
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (file) void player.loadFile(file);
});

rendererSel.addEventListener('change', () => {
  player.setAttribute('renderer', rendererSel.value);
});

const params = new URLSearchParams(window.location.search);
const spvParam = params.get('spv');
if (spvParam) {
  player.setAttribute('src', spvParam);
} else {
  loadSampleDemo();
}
