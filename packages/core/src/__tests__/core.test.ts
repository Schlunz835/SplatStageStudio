import { describe, expect, it } from 'vitest';
import {
  COLMAP_TO_GL_MAT4,
  IDENTITY_MAT4,
  SingleFileSpvProvider,
  computeFloorAlignmentMatrix,
  computeNorthAlignmentMatrix,
  computePointPairAlignmentMatrix,
  createEmptyProject,
  decomposeMat4ToTRS,
  eulerDegToQuat,
  evaluateCameraPath,
  evaluateTimeline,
  findPreviousSentenceBoundaryUs,
  focalToFovDeg,
  formatTimecode,
  framesToUs,
  inspectPlyBlobHeader,
  isPointInWalkableArea,
  mat4FromTRS,
  normalizePlyForSpark,
  packSpvContainer,
  parseColmapCamerasTxt,
  parseColmapImagesTxt,
  parseFrontIndexFromBytes,
  parseWebVtt,
  planReturnPath,
  projectWorldToScreen,
  resolveSlidingCollision,
  rotateVec3ByQuat,
  runPreflight,
  secToUs,
  snapDurationUsToFps,
  snapManifestTimelineToFps,
  snapUsToFps,
  solvePnP,
  solvePnPRansac,
  transformCameraPoseByMat4,
  transformPointByMat4,
  usToFrames,
  validateManifest,
  validateZipPath,
  vec3Dist,
  vec3Sub,
  type CameraPath,
  type WalkableArea,
} from '../index.js';

describe('@splatstage/core time & schema', () => {
  it('snaps microseconds cleanly to 25/30/60 fps and formats timecode', () => {
    expect(secToUs(1.5)).toBe(1_500_000);
    const snapped = snapUsToFps(1_000_001, 25);
    expect(snapped).toBe(1_000_000);
    expect(formatTimecode(secToUs(65.5), 30)).toBe('01:05:15');
  });

  it('locks all manifest timestamps and durations to integer frame boundaries across fps presets', () => {
    for (const fps of [24, 25, 30, 50, 60] as const) {
      const proj = createEmptyProject('FrameLock');
      proj.manifest.project.fps = fps;
      proj.manifest.project.durationUs = 10_012_345;
      proj.manifest.timeline.visualTrack.push({
        id: 'v1',
        kind: 'video',
        assetId: 'a1',
        startUs: 123_456,
        endUs: 2_345_678,
        inUs: 11_111,
      });
      proj.manifest.timeline.visualTrack.push({
        id: 's1',
        kind: '3dgs',
        assetId: 'sp1',
        variant: 'default',
        startUs: 1_999_999,
        endUs: 5_001_234,
        cameraPath: {
          positionInterpolation: 'catmull-rom-centripetal',
          rotationInterpolation: 'squad',
          constantSpeed: true,
          keyframes: [
            {
              id: 'k0',
              tRelUs: 55_555,
              pos: [0, 1.6, 3],
              rotQuat: [0, 0, 0, 1],
              fovVerticalDeg: 45,
              sensorWidthMm: 36,
              focalMm: 24,
            },
          ],
        },
      });
      proj.manifest.timeline.transitions.push({
        id: 'tr1',
        type: 'match-dissolve',
        fromClipId: 'v1',
        toClipId: 's1',
        startUs: 1_999_999,
        durationUs: 1_234_567,
        curve: 'smoothstep',
        cameraMoveDelayUs: 812_345,
        frameOpenAfterUs: 512_345,
      });
      proj.manifest.timeline.audioTrack.push({
        id: 'au1',
        assetId: 'aud1',
        startUs: 44_444,
        endUs: 3_333_333,
        fadeInUs: 123_456,
        fadeOutUs: 234_567,
      });
      proj.manifest.timeline.overlayTrack = [
        { id: 'ov1', title: 'Titel', startUs: 55_555, endUs: 1_555_555 },
      ];
      proj.manifest.timeline.interactionZones.push({
        id: 'iz1',
        segmentId: 's1',
        startUs: 2_111_111,
        endUs: 4_888_888,
        freeModeAllowed: true,
        clockBehavior: 'pause',
        navigationMode: 'walk',
        autoReturnAfterInactivityUs: 15_012_345,
        walkableAreaId: 'w1',
      });
      proj.manifest.timeline.chapters.push({
        id: 'ch1',
        title: 'Kapitel',
        timeUs: 1_234_567,
        is3D: true,
      });

      snapManifestTimelineToFps(proj.manifest);

      const assertOnFrame = (us: number) => {
        expect(framesToUs(usToFrames(us, fps), fps)).toBe(us);
      };

      assertOnFrame(proj.manifest.project.durationUs);
      for (const c of proj.manifest.timeline.visualTrack) {
        assertOnFrame(c.startUs);
        assertOnFrame(c.endUs);
        expect(c.endUs).toBeGreaterThan(c.startUs);
        if (c.inUs !== undefined) assertOnFrame(c.inUs);
        if (c.cameraPath) {
          for (const kf of c.cameraPath.keyframes) assertOnFrame(kf.tRelUs);
        }
      }
      for (const tr of proj.manifest.timeline.transitions) {
        assertOnFrame(tr.startUs);
        assertOnFrame(tr.durationUs);
        expect(tr.durationUs).toBeGreaterThan(0);
        if (tr.cameraMoveDelayUs !== undefined) assertOnFrame(tr.cameraMoveDelayUs);
        if (tr.frameOpenAfterUs !== undefined) assertOnFrame(tr.frameOpenAfterUs);
      }
      for (const au of proj.manifest.timeline.audioTrack) {
        assertOnFrame(au.startUs);
        assertOnFrame(au.endUs);
        if (au.fadeInUs !== undefined) assertOnFrame(au.fadeInUs);
        if (au.fadeOutUs !== undefined) assertOnFrame(au.fadeOutUs);
      }
      for (const ov of proj.manifest.timeline.overlayTrack ?? []) {
        assertOnFrame(ov.startUs);
        assertOnFrame(ov.endUs);
      }
      for (const iz of proj.manifest.timeline.interactionZones) {
        assertOnFrame(iz.startUs);
        assertOnFrame(iz.endUs);
        assertOnFrame(iz.autoReturnAfterInactivityUs);
      }
      for (const ch of proj.manifest.timeline.chapters) {
        assertOnFrame(ch.timeUs);
      }
    }
  });

  it('validates schemaVersion SemVer rules', () => {
    const proj = createEmptyProject('Test');
    expect(validateManifest(proj.manifest).valid).toBe(true);

    proj.manifest.schemaVersion = '2.0.0';
    const majorErr = validateManifest(proj.manifest);
    expect(majorErr.valid).toBe(false);
    expect(majorErr.errors[0]).toContain('neuere Player-Version');
  });
});

describe('@splatstage/core camera math & SQUAD', () => {
  it('evaluates Catmull-Rom + SQUAD + constantSpeed smoothly', () => {
    const path: CameraPath = {
      positionInterpolation: 'catmull-rom-centripetal',
      rotationInterpolation: 'squad',
      constantSpeed: true,
      keyframes: [
        {
          tRelUs: 0,
          pos: [0, 1.6, 4],
          rotQuat: eulerDegToQuat(0, 0, 0),
          fovVerticalDeg: 45,
          sensorWidthMm: 36,
          focalMm: 24,
        },
        {
          tRelUs: 2_000_000,
          pos: [2, 1.6, 2],
          rotQuat: eulerDegToQuat(-45, 0, 0),
          fovVerticalDeg: 35,
          sensorWidthMm: 36,
          focalMm: 31,
        },
        {
          tRelUs: 4_000_000,
          pos: [4, 1.6, 0],
          rotQuat: eulerDegToQuat(-90, 0, 0),
          fovVerticalDeg: 45,
          sensorWidthMm: 36,
          focalMm: 24,
        },
      ],
    };

    const mid = evaluateCameraPath(path, 2_000_000);
    expect(mid.pos[0]).toBeCloseTo(2, 2);
    expect(mid.pos[2]).toBeCloseTo(2, 2);
    expect(mid.fovVerticalDeg).toBeCloseTo(35, 2);

    const quarter = evaluateCameraPath(path, 1_000_000);
    expect(quarter.pos[0]).toBeGreaterThan(0.5);
    expect(quarter.pos[0]).toBeLessThan(1.5);
  });

  it('computes focal length to FOV conversion consistently', () => {
    expect(focalToFovDeg(24, 24)).toBeCloseTo(53.13, 1);
  });
});

describe('@splatstage/core collision & A* return path', () => {
  const area: WalkableArea = {
    id: 'wa_1',
    splatId: 'splat_1',
    defaultEyeHeightM: 1.6,
    minHeightM: 1.2,
    maxHeightM: 2.2,
    pitchLimitDeg: [-55, 50],
    outerPolygonXZ: [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ],
    holesXZ: [
      [
        [4, 4],
        [6, 4],
        [6, 6],
        [4, 6],
      ],
    ],
  };

  it('detects holes and slides along boundaries', () => {
    expect(isPointInWalkableArea(2, 2, area)).toBe(true);
    expect(isPointInWalkableArea(5, 5, area)).toBe(false);
    expect(isPointInWalkableArea(12, 5, area)).toBe(false);

    const slid = resolveSlidingCollision([2, 1.6, 2], [11, 2.8, 3], area);
    expect(slid[0]).toBe(2);
    expect(slid[1]).toBe(2.2);
    expect(slid[2]).toBe(3);
  });

  it('plans spline for clear sight and A* around central pillar hole', () => {
    const clear = planReturnPath([1, 1.6, 1], [3, 1.6, 2], area);
    expect(clear.mode).toBe('spline');

    const blocked = planReturnPath([2, 1.6, 5], [8, 1.6, 5], area);
    expect(blocked.mode).toBe('astar');
    expect(blocked.points.length).toBeGreaterThan(2);
  });
});

describe('@splatstage/core evaluator & auto-ducking', () => {
  it('evaluates match-dissolve weight, cameraMoveDelayUs, and speech auto-ducking', () => {
    const proj = createEmptyProject('Eval Test');
    const m = proj.manifest;
    m.project.durationUs = secToUs(20);
    m.assets.videos.v1 = {
      id: 'v1',
      src: 'video/v1.mp4',
      mime: 'video/mp4',
      durationUs: secToUs(10),
      width: 1920,
      height: 1080,
      fps: 25,
    };
    m.assets.splats.s1 = {
      id: 's1',
      format: 'spz',
      alignmentMatrix4x4: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      lods: { lite: { src: 'splats/s1.spz', splatCount: 200_000, shDegree: 0 } },
      variants: ['default'],
    };
    m.assets.audio.speech = {
      id: 'speech',
      src: 'audio/speech.m4a',
      mime: 'audio/mp4',
      category: 'speech',
      durationUs: secToUs(10),
    };
    m.assets.audio.music = {
      id: 'music',
      src: 'audio/music.m4a',
      mime: 'audio/mp4',
      category: 'music',
      durationUs: secToUs(20),
      duckingDbUnderSpeech: -12,
    };
    m.timeline.visualTrack = [
      { id: 'c1', kind: 'video', assetId: 'v1', startUs: 0, endUs: secToUs(10) },
      {
        id: 'c2',
        kind: '3dgs',
        assetId: 's1',
        startUs: secToUs(8),
        endUs: secToUs(20),
        cameraPath: {
          positionInterpolation: 'linear',
          rotationInterpolation: 'slerp',
          constantSpeed: false,
          keyframes: [
            { tRelUs: 0, pos: [0, 1.6, 3], rotQuat: [0, 0, 0, 1], fovVerticalDeg: 45, sensorWidthMm: 36, focalMm: 24 },
            { tRelUs: secToUs(10), pos: [5, 1.6, 3], rotQuat: [0, 0, 0, 1], fovVerticalDeg: 45, sensorWidthMm: 36, focalMm: 24 },
          ],
        },
      },
    ];
    m.timeline.transitions = [
      {
        id: 'tr1',
        type: 'match-dissolve',
        fromClipId: 'c1',
        toClipId: 'c2',
        startUs: secToUs(8),
        durationUs: secToUs(2),
        curve: 'smoothstep',
        cameraMoveDelayUs: secToUs(0.8),
        matchCalibrated: true,
        matchErrorPx: 1.1,
      },
    ];
    m.timeline.audioTrack = [
      { id: 'a1', assetId: 'speech', startUs: 0, endUs: secToUs(6) },
      { id: 'a2', assetId: 'music', startUs: 0, endUs: secToUs(20) },
    ];

    const midBlend = evaluateTimeline(m, secToUs(8.5));
    expect(midBlend.splatWeight).toBeGreaterThan(0.1);
    expect(midBlend.splatWeight).toBeLessThan(0.5);
    // Camera is still held during the first 0.8s of the 3D clip!
    expect(midBlend.cameraPose?.pos[0]).toBeCloseTo(0, 5);

    // Camera stays continuous after transition ends (no 0.8s jump!)
    const justBeforeEnd = evaluateTimeline(m, secToUs(9.99));
    const justAfterEnd = evaluateTimeline(m, secToUs(10.01));
    expect(Math.abs((justAfterEnd.cameraPose?.pos[0] ?? 0) - (justBeforeEnd.cameraPose?.pos[0] ?? 0))).toBeLessThan(0.05);
    // 9:16 frame opens smoothly AFTER the transition finishes
    expect(justBeforeEnd.frameOpenProgress).toBe(0);
    expect(justAfterEnd.frameOpenProgress).toBeGreaterThan(0);
    expect(justAfterEnd.frameOpenProgress).toBeLessThan(0.1);

    const ducked = evaluateTimeline(m, secToUs(3));
    expect(ducked.isSpeechActive).toBe(true);
    const musicActive = ducked.activeAudio.find((a) => a.category === 'music');
    expect(musicActive?.linearGain).toBeCloseTo(Math.pow(10, -12 / 20), 2);
  });

  it('evaluates new Animus/shockwave transition effects across video->3dgs, 3dgs->video, and 3dgs->3dgs', () => {
    const effects = ['monochrome-topdown', 'cyan-shockwave', 'animus-materialize'] as const;
    for (const effect of effects) {
      const proj = createEmptyProject(`Transition ${effect}`);
      const m = proj.manifest;
      m.project.durationUs = secToUs(20);
      m.assets.videos['v1'] = { id: 'v1', src: 'v.mp4', mime: 'video/mp4', durationUs: secToUs(10), width: 1920, height: 1080, fps: 30 };
      m.assets.splats['s1'] = { id: 's1', format: 'spz', alignmentMatrix4x4: IDENTITY_MAT4, lods: { lite: { src: 's1.spz', splatCount: 1000, shDegree: 0 } }, variants: ['default'] };
      m.assets.splats['s2'] = { id: 's2', format: 'spz', alignmentMatrix4x4: IDENTITY_MAT4, lods: { lite: { src: 's2.spz', splatCount: 1000, shDegree: 0 } }, variants: ['default'] };
      m.timeline.visualTrack = [
        { id: 'c_vid', kind: 'video', assetId: 'v1', startUs: 0, endUs: secToUs(6) },
        { id: 'c_s1', kind: '3dgs', assetId: 's1', startUs: secToUs(4), endUs: secToUs(12) },
        { id: 'c_s2', kind: '3dgs', assetId: 's2', startUs: secToUs(10), endUs: secToUs(16) },
        { id: 'c_vid2', kind: 'video', assetId: 'v1', startUs: secToUs(14), endUs: secToUs(20) },
      ];
      m.timeline.transitions = [
        {
          id: 'tr_v2s',
          type: 'match-dissolve',
          effect,
          fromClipId: 'c_vid',
          toClipId: 'c_s1',
          startUs: secToUs(4),
          durationUs: secToUs(2),
          curve: 'linear',
        },
        {
          id: 'tr_s2s',
          type: 'crossfade',
          effect,
          fromClipId: 'c_s1',
          toClipId: 'c_s2',
          startUs: secToUs(10),
          durationUs: secToUs(2),
          curve: 'linear',
        },
        {
          id: 'tr_s2v',
          type: 'match-dissolve',
          effect,
          fromClipId: 'c_s2',
          toClipId: 'c_vid2',
          startUs: secToUs(14),
          durationUs: secToUs(2),
          curve: 'linear',
        },
      ];

      // video -> 3dgs: progress rises from 0 to 1
      const v2sEarly = evaluateTimeline(m, secToUs(4.4));
      const v2sLate = evaluateTimeline(m, secToUs(5.6));
      expect(v2sEarly.transitionEffect).toBe(effect);
      expect(v2sEarly.transitionProgress).toBeCloseTo(0.2, 4);
      expect(v2sLate.transitionProgress).toBeCloseTo(0.8, 4);
      expect(v2sLate.transitionProgress).toBeGreaterThan(v2sEarly.transitionProgress);

      // 3dgs -> 3dgs: switches activeSplatClip to toClip and progress rises from 0 to 1
      const s2sEarly = evaluateTimeline(m, secToUs(10.4));
      const s2sLate = evaluateTimeline(m, secToUs(11.6));
      expect(s2sEarly.activeSplatClip?.id).toBe('c_s2');
      expect(s2sEarly.activeSplatId).toBe('s2');
      expect(s2sEarly.splatWeight).toBe(1);
      expect(s2sEarly.transitionEffect).toBe(effect);
      expect(s2sEarly.transitionProgress).toBeCloseTo(0.2, 4);
      expect(s2sLate.transitionProgress).toBeCloseTo(0.8, 4);

      // 3dgs -> video: progress falls from 1 to 0
      const s2vEarly = evaluateTimeline(m, secToUs(14.4));
      const s2vLate = evaluateTimeline(m, secToUs(15.6));
      expect(s2vEarly.transitionEffect).toBe(effect);
      expect(s2vEarly.transitionProgress).toBeCloseTo(0.8, 4);
      expect(s2vLate.transitionProgress).toBeCloseTo(0.2, 4);
      expect(s2vLate.transitionProgress).toBeLessThan(s2vEarly.transitionProgress);
    }
  });
});

describe('@splatstage/core Store-ZIP (.spv) & Security', () => {
  it('packs front-loaded Store-ZIP and reads via SingleFileSpvProvider', async () => {
    const proj = createEmptyProject('StoreZIP Test');
    const splatBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const posterBytes = new Uint8Array([9, 10, 11, 12]);
    const { bytes, index } = await packSpvContainer(
      [
        { path: 'splats/main/lite.spz', bytes: splatBytes },
        { path: 'posters/cover.webp', bytes: posterBytes },
      ],
      proj.manifest,
    );

    expect(index.magic).toBe('SPV1');
    const parsedHead = parseFrontIndexFromBytes(bytes.subarray(0, Math.min(bytes.length, 131_072)));
    expect(parsedHead.manifestOffset).toBe(index.manifestOffset);

    const provider = new SingleFileSpvProvider(new Blob([bytes.buffer as ArrayBuffer]));
    const manifest = await provider.getManifest();
    expect(manifest.project.title).toBe('StoreZIP Test');
    const readSplat = await provider.readAssetBytes('splats/main/lite.spz');
    expect(Array.from(readSplat)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    provider.dispose();
  });

  it('rejects directory traversal, backslash paths, and executable scripts', () => {
    expect(() => validateZipPath('../etc/passwd')).toThrow();
    expect(() => validateZipPath('/abs/path.txt')).toThrow();
    expect(() => validateZipPath('a\\b.txt')).toThrow();
    expect(() => validateZipPath('scripts/evil.js')).toThrow();
    expect(() => validateZipPath('index.html')).toThrow();
    expect(validateZipPath('splats/room1/lite.sog')).toBe('splats/room1/lite.sog');
  });

  it('parses WebVTT subtitles, transforms COLMAP poses with alignment matrix, and aligns North axis', () => {
    const cues = parseWebVtt(`WEBVTT\n\n00:00:01.000 --> 00:00:03.500\nHallo Raum\n\n00:04.000 --> 00:06.000\nZweite Zeile`);
    expect(cues).toHaveLength(2);
    expect(cues[0].startUs).toBe(1_000_000);
    expect(cues[1].text).toBe('Zweite Zeile');

    const imgs = parseColmapImagesTxt(`1 1 0 0 0 0 0 -5 1 frame_001.png\n100 200 1\n`);
    const transformed = transformCameraPoseByMat4(imgs[0].rawPosition, imgs[0].rawRotationQuat, COLMAP_TO_GL_MAT4);
    expect(transformed.pos[0]).toBeCloseTo(imgs[0].position[0], 4);
    expect(transformed.pos[1]).toBeCloseTo(imgs[0].position[1], 4);
    expect(transformed.pos[2]).toBeCloseTo(imgs[0].position[2], 4);

    const northMat = computeNorthAlignmentMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], [0, 0, 0], [2, 0, 0]);
    const mapped = transformPointByMat4([2, 0, 0], northMat);
    expect(mapped[0]).toBeCloseTo(0, 4);
    expect(mapped[2]).toBeCloseTo(-2, 4);

    const proj = projectWorldToScreen([0, 1.6, 0], [0, 1.6, 4], [0, 0, 0, 1], 45, 16 / 9);
    expect(proj.visible).toBe(true);
    expect(proj.x).toBeCloseTo(0.5, 3);
    expect(proj.y).toBeCloseTo(0.5, 3);

    expect(findPreviousSentenceBoundaryUs([2_000_000, 5_000_000, 9_000_000], 6_200_000)).toBe(5_000_000);
  });
});

describe('@splatstage/core COLMAP, PnP & Preflight', () => {
  it('parses COLMAP cameras.txt and images.txt', () => {
    const cams = parseColmapCamerasTxt(`# comment\n1 PINHOLE 1920 1080 1280 1280 960 540\n`);
    expect(cams[1].focalPx).toBe(1280);

    const imgs = parseColmapImagesTxt(`1 1 0 0 0 0 0 -5 1 frame_001.png\n100 200 1\n`);
    expect(imgs).toHaveLength(1);
    expect(imgs[0].name).toBe('frame_001.png');
    expect(imgs[0].position[2]).toBeCloseTo(-5, 4);
  });

  it('solves 6-DOF pose via PnP below 1 px reprojection error', () => {
    const truePos: [number, number, number] = [1.2, 1.6, 3.8];
    const trueRot = eulerDegToQuat(-15, 5, 0);
    const w = 1920;
    const h = 1080;
    const sensorW = 36;
    const focalMm = 24;
    const focalPx = (focalMm / sensorW) * w;

    const worldPts: [number, number, number][] = [
      [-1.5, 0.5, -1.0],
      [2.2, 0.8, -0.5],
      [1.8, 2.7, -1.2],
      [-1.0, 2.5, 0.2],
      [0.3, 1.4, -2.0],
      [3.0, 1.9, -1.8],
    ];

    const corr = worldPts.map((wp) => {
      const rel = vec3Sub(wp, truePos);
      const invRot: [number, number, number, number] = [-trueRot[0], -trueRot[1], -trueRot[2], trueRot[3]];
      const loc = rotateVec3ByQuat(rel, invRot);
      const u = w / 2 + (loc[0] / -loc[2]) * focalPx;
      const v = h / 2 - (loc[1] / -loc[2]) * focalPx;
      return { pixel: [u, v] as [number, number], world: wp };
    });

    const solved = solvePnP(corr, {
      imageWidth: w,
      imageHeight: h,
      sensorWidthMm: sensorW,
      initialPos: [0.8, 1.4, 4.2],
      initialRotQuat: eulerDegToQuat(-5, 0, 0),
      initialFocalMm: 24,
    });

    expect(solved.reprojectionErrorPx).toBeLessThan(0.5);
    expect(solved.pos[0]).toBeCloseTo(truePos[0], 1);
    expect(solved.pos[2]).toBeCloseTo(truePos[2], 1);
  });

  it('recovers 6-DOF pose robustly via solvePnPRansac despite coarse outliers', () => {
    const truePos: [number, number, number] = [0.9, 1.65, 4.1];
    const trueRot = eulerDegToQuat(-12, 4, 0);
    const w = 1920;
    const h = 1080;
    const sensorW = 36;
    const focalMm = 24;
    const focalPx = (focalMm / sensorW) * w;

    const worldPts: [number, number, number][] = [
      [-2.2, 0.4, -0.8],
      [2.4, 0.7, -0.6],
      [2.1, 2.8, -1.4],
      [-1.8, 2.6, -0.2],
      [0.2, 1.3, -2.4],
      [3.1, 1.8, -2.0],
      [-2.6, 1.6, -2.2],
      [1.1, 0.5, -1.6],
      [-0.7, 2.9, -1.9],
      [1.6, 2.2, -0.4],
      [-1.2, 0.9, -1.2],
      [0.5, 2.1, -3.1],
    ];

    const invRot: [number, number, number, number] = [-trueRot[0], -trueRot[1], -trueRot[2], trueRot[3]];
    const corr = worldPts.map((wp) => {
      const rel = vec3Sub(wp, truePos);
      const loc = rotateVec3ByQuat(rel, invRot);
      const u = w / 2 + (loc[0] / -loc[2]) * focalPx;
      const v = h / 2 - (loc[1] / -loc[2]) * focalPx;
      return { pixel: [u, v] as [number, number], world: wp };
    });

    // Inject 6 coarse outliers shifted 120-280 px off
    const outlierOffsets: Array<[number, number]> = [
      [180, -140],
      [-240, 120],
      [260, 190],
      [-190, -210],
      [130, 270],
      [-280, 90],
    ];
    for (let i = 0; i < outlierOffsets.length; i++) {
      const base = corr[i];
      corr.push({
        pixel: [base.pixel[0] + outlierOffsets[i][0], base.pixel[1] + outlierOffsets[i][1]],
        world: base.world,
      });
    }

    const solved = solvePnPRansac(corr, {
      imageWidth: w,
      imageHeight: h,
      sensorWidthMm: sensorW,
      initialPos: [0.2, 1.4, 4.6],
      initialRotQuat: eulerDegToQuat(-2, 0, 0),
      initialFocalMm: 24,
      estimateFocal: true,
      iterations: 100,
      inlierThresholdPx: 12,
    });

    expect(solved.inlierCount).toBeGreaterThanOrEqual(10);
    expect(solved.reprojectionErrorPx).toBeLessThan(1.5);
    expect(vec3Dist(solved.pos, truePos)).toBeLessThan(0.15);
  });

  it('computes floor alignment matrix and runs preflight checks', () => {
    const mat = computeFloorAlignmentMatrix(
      [[0, 1, 0], [2, 1, 0], [0, 1, -2]],
      { p1: [0, 1, 0], p2: [2, 1, 0], realDistanceM: 4.0 },
    );
    expect(mat[0]).toBeCloseTo(2.0, 3); // 2x scale

    const proj = createEmptyProject('Preflight');
    const res = runPreflight(proj);
    expect(res.passed).toBe(false);
    expect(res.blockers.some((b) => b.code === 'EMPTY_TIMELINE')).toBe(true);
    expect(res.warnings.some((w) => w.code === 'PRIVACY_UNCONFIRMED')).toBe(true);
  });

  it('decomposes Mat4 to TRS and aligns 3 point pairs between two splats', () => {
    const q = eulerDegToQuat(35, -10, 5);
    const mat = mat4FromTRS([1.5, -0.4, 2.2], q, 1.8);
    const dec = decomposeMat4ToTRS(mat);
    expect(dec.pos[0]).toBeCloseTo(1.5, 4);
    expect(dec.pos[1]).toBeCloseTo(-0.4, 4);
    expect(dec.pos[2]).toBeCloseTo(2.2, 4);
    expect(dec.scale).toBeCloseTo(1.8, 4);
    expect(dec.yaw).toBeCloseTo(35, 2);

    const srcPts: [[number, number, number], [number, number, number], [number, number, number]] = [
      [0, 0, 0],
      [2, 0, 0],
      [0, 0, -2],
    ];
    const tgtPts: [[number, number, number], [number, number, number], [number, number, number]] = [
      transformPointByMat4(srcPts[0], mat),
      transformPointByMat4(srcPts[1], mat),
      transformPointByMat4(srcPts[2], mat),
    ];
    const alignedMat = computePointPairAlignmentMatrix(srcPts, tgtPts, true);
    for (let i = 0; i < 3; i++) {
      const mapped = transformPointByMat4(srcPts[i], alignedMat);
      expect(vec3Dist(mapped, tgtPts[i])).toBeLessThan(0.001);
    }
  });
});

function buildSyntheticShPlyBlob(
  vertices: Array<{ x: number; y: number; z: number; opacity: number; fRestMarkerOffset?: number }>,
  fRestCount: number,
  includeNormals = true
): Blob {
  const lines = [
    'ply',
    'format binary_little_endian 1.0',
    `element vertex ${vertices.length}`,
    'property float x',
    'property float y',
    'property float z',
  ];
  if (includeNormals) {
    lines.push('property float nx', 'property float ny', 'property float nz');
  }
  lines.push(
    'property float f_dc_0',
    'property float f_dc_1',
    'property float f_dc_2',
    'property float opacity',
    'property float scale_0',
    'property float scale_1',
    'property float scale_2',
    'property float rot_0',
    'property float rot_1',
    'property float rot_2',
    'property float rot_3'
  );
  for (let i = 0; i < fRestCount; i++) {
    lines.push(`property float f_rest_${i}`);
  }
  lines.push('end_header');
  const headerBytes = new TextEncoder().encode(`${lines.join('\n')}\n`);

  const floatsPerVertex = (includeNormals ? 17 : 14) + fRestCount;
  const data = new Float32Array(vertices.length * floatsPerVertex);
  for (let v = 0; v < vertices.length; v++) {
    const base = v * floatsPerVertex;
    const vert = vertices[v];
    let p = base;
    data[p++] = vert.x;
    data[p++] = vert.y;
    data[p++] = vert.z;
    if (includeNormals) {
      data[p++] = 0;
      data[p++] = 0;
      data[p++] = 0;
    }
    data[p++] = 0.5;
    data[p++] = 0.25;
    data[p++] = -0.25;
    data[p++] = vert.opacity;
    data[p++] = -4.0;
    data[p++] = -4.0;
    data[p++] = -4.0;
    data[p++] = 1.0;
    data[p++] = 0.0;
    data[p++] = 0.0;
    data[p++] = 0.0;
    const markerOffset = vert.fRestMarkerOffset ?? 0;
    for (let r = 0; r < fRestCount; r++) {
      data[p + r] = markerOffset + r;
    }
  }
  return new Blob([headerBytes, data.buffer], { type: 'application/octet-stream' });
}

describe('PLY Normalizer for Spark', () => {
  it('detects SH4 (72 f_rest) and normalizes <= 1.5M splats to channel-major SH1 (9 f_rest)', async () => {
    const blob = buildSyntheticShPlyBlob(
      [
        { x: 1, y: 2, z: 3, opacity: 2.0, fRestMarkerOffset: 100 },
        { x: 4, y: 5, z: 6, opacity: -6.0, fRestMarkerOffset: 200 },
      ],
      72,
      true
    );
    const inspection = await inspectPlyBlobHeader(blob);
    expect(inspection.fatalError).toBeUndefined();
    expect(inspection.detectedFormat).toBe('ply');
    expect(inspection.fRestCount).toBe(72);
    expect(inspection.vertexCount).toBe(2);
    expect(inspection.vertexStride).toBe((17 + 72) * 4);
    expect(inspection.needsNormalization).toBe(true);

    const progressUpdates: number[] = [];
    const norm = await normalizePlyForSpark(blob, inspection, {
      onProgress: (p) => progressUpdates.push(p.percent),
    });
    expect(norm.shDegree).toBe(1);
    expect(norm.fRestCount).toBe(9);
    expect(norm.vertexCount).toBe(2);
    expect(norm.prunedCount).toBe(0);
    expect(progressUpdates.at(-1)).toBe(100);

    const recheck = await inspectPlyBlobHeader(norm.blob);
    expect(recheck.fatalError).toBeUndefined();
    expect(recheck.fRestCount).toBe(9);
    expect(recheck.vertexCount).toBe(2);
    expect(recheck.vertexStride).toBe(23 * 4);

    // Verify channel-major extraction: for fRestCount=72 (k=24), SH1 indices are 0..2, 24..26, 48..50
    const buf = await norm.blob.arrayBuffer();
    const outFloats = new Float32Array(buf.slice(recheck.headerByteLength!));
    expect(outFloats[0]).toBeCloseTo(1);
    expect(outFloats[1]).toBeCloseTo(2);
    expect(outFloats[2]).toBeCloseTo(3);
    expect(Array.from(outFloats.slice(14, 23))).toEqual([100, 101, 102, 124, 125, 126, 148, 149, 150]);
  });

  it('downgrades large SH4 scans (> threshold) to SH0 and prunes alpha < 0.02 splats with fallback when all pruned', async () => {
    const blob = buildSyntheticShPlyBlob(
      [
        { x: 10, y: 0, z: 0, opacity: 1.5 }, // alpha ~0.82 -> kept
        { x: 20, y: 0, z: 0, opacity: -5.0 }, // alpha ~0.0067 < 0.02 -> pruned
        { x: 30, y: 0, z: 0, opacity: -2.0 }, // alpha ~0.12 -> kept
      ],
      72,
      true
    );
    const inspection = await inspectPlyBlobHeader(blob);
    const norm = await normalizePlyForSpark(blob, inspection, {
      sh0AboveVertices: 2,
      chunkBytes: 512,
    });
    expect(norm.shDegree).toBe(0);
    expect(norm.fRestCount).toBe(0);
    expect(norm.vertexCount).toBe(2);
    expect(norm.prunedCount).toBe(1);

    const recheck = await inspectPlyBlobHeader(norm.blob);
    expect(recheck.fRestCount).toBe(0);
    expect(recheck.vertexStride).toBe(14 * 4);
    const outFloats = new Float32Array((await norm.blob.arrayBuffer()).slice(recheck.headerByteLength!));
    expect(outFloats[0]).toBeCloseTo(10);
    expect(outFloats[14]).toBeCloseTo(30);

    // Fallback when every vertex has opacity < -3.89: keeps all vertices instead of producing an empty PLY
    const allLowBlob = buildSyntheticShPlyBlob(
      [
        { x: 1, y: 2, z: 3, opacity: -6.0 },
        { x: 4, y: 5, z: 6, opacity: -7.0 },
      ],
      72,
      false
    );
    const allLowInspect = await inspectPlyBlobHeader(allLowBlob);
    const fallbackNorm = await normalizePlyForSpark(allLowBlob, allLowInspect, { sh0AboveVertices: 1 });
    expect(fallbackNorm.shDegree).toBe(0);
    expect(fallbackNorm.vertexCount).toBe(2);
    expect(fallbackNorm.prunedCount).toBe(0);
  });
});
