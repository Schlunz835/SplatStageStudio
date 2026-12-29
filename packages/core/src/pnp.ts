import {
  focalToFovDeg,
  lookAtQuat,
  mat4FromTRS,
  mat4Multiply,
  quatConjugate,
  quatMul,
  quatNorm,
  rotateVec3ByQuat,
  rotationMat3ToQuat,
  transformPointByMat4,
  vec3Cross,
  vec3Dist,
  vec3Len,
  vec3Norm,
  vec3Sub,
} from './math.js';
import type { Mat4Tuple, Quat, Vec2, Vec3 } from './schema.js';

export interface ColmapCamera {
  id: number;
  model: string;
  width: number;
  height: number;
  focalPx: number;
  cx: number;
  cy: number;
  k1: number;
}

export interface ColmapImagePose {
  id: number;
  name: string;
  cameraId: number;
  /** Camera position in OpenGL world space (+Y up, assuming 180° X flip from raw COLMAP) */
  position: Vec3;
  /** Camera orientation quaternion in OpenGL world space (looks down -Z) */
  rotationQuat: Quat;
  /** Camera position in raw unflipped COLMAP splat coordinates (ready to multiply by any alignmentMatrix4x4) */
  rawPosition: Vec3;
  /** Camera orientation in raw unflipped COLMAP coordinates (OpenGL -Z forward camera in COLMAP world) */
  rawRotationQuat: Quat;
}

export function parseColmapCamerasTxt(text: string): Record<number, ColmapCamera> {
  const result: Record<number, ColmapCamera> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    const id = Number(parts[0]);
    const model = parts[1];
    const width = Number(parts[2]);
    const height = Number(parts[3]);
    const params = parts.slice(4).map(Number);

    let focalPx = params[0] || width;
    let cx = width / 2;
    let cy = height / 2;
    let k1 = 0;

    if (model === 'SIMPLE_PINHOLE' || model === 'SIMPLE_RADIAL') {
      focalPx = params[0];
      cx = params[1] ?? cx;
      cy = params[2] ?? cy;
      k1 = params[3] ?? 0;
    } else if (model === 'PINHOLE' || model === 'OPENCV') {
      focalPx = 0.5 * (params[0] + (params[1] ?? params[0]));
      cx = params[2] ?? cx;
      cy = params[3] ?? cy;
      k1 = params[4] ?? 0;
    }

    result[id] = { id, model, width, height, focalPx, cx, cy, k1 };
  }
  return result;
}

/**
 * Parses COLMAP `images.txt` (every image occupies 2 lines; second line holds 2D keypoints).
 * Converts COLMAP world-to-camera (X right, Y down, Z forward) into OpenGL/glTF camera pose (+Y up, -Z forward).
 */
export function parseColmapImagesTxt(text: string): ColmapImagePose[] {
  const poses: ColmapImagePose[] = [];
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  for (let i = 0; i < lines.length; i += 2) {
    const parts = lines[i].split(/\s+/);
    if (parts.length < 10) continue;
    const id = Number(parts[0]);
    const qw = Number(parts[1]);
    const qx = Number(parts[2]);
    const qy = Number(parts[3]);
    const qz = Number(parts[4]);
    const tx = Number(parts[5]);
    const ty = Number(parts[6]);
    const tz = Number(parts[7]);
    const cameraId = Number(parts[8]);
    const name = parts.slice(9).join(' ');

    // COLMAP stores R_wc (world -> cam), t_wc. Camera center C_w = -R_wc^T * t_wc
    const qWc: Quat = quatNorm([qx, qy, qz, qw]);
    const qCw = quatConjugate(qWc);
    const negT: Vec3 = [-tx, -ty, -tz];
    const camCenterColmap = rotateVec3ByQuat(negT, qCw);

    // Flip Y & Z axes to convert OpenCV (+Y down, +Z forward) -> OpenGL (+Y up, -Z forward)
    const flip180X: Quat = [1, 0, 0, 0]; // 180 deg around X flips Y and Z
    const rawRotationQuat = quatNorm(quatMul(qCw, flip180X));
    const glCamQuat = quatNorm(quatMul(flip180X, rawRotationQuat));
    const position: Vec3 = [camCenterColmap[0], -camCenterColmap[1], -camCenterColmap[2]];

    poses.push({
      id,
      name,
      cameraId,
      position,
      rotationQuat: glCamQuat,
      rawPosition: camCenterColmap,
      rawRotationQuat,
    });
  }
  return poses;
}

export interface PnPCorrespondence {
  /** 2D pixel coordinate in the video frame */
  pixel: Vec2;
  /** 3D world coordinate in the aligned splat scene */
  world: Vec3;
}

export interface PnPOptions {
  imageWidth: number;
  imageHeight: number;
  sensorWidthMm?: number;
  initialPos?: Vec3;
  initialRotQuat?: Quat;
  initialFocalMm?: number;
  estimateFocal?: boolean;
}

export interface PnPResult {
  pos: Vec3;
  rotQuat: Quat;
  focalMm: number;
  fovVerticalDeg: number;
  reprojectionErrorPx: number;
}

function projectPoint(
  world: Vec3,
  camPos: Vec3,
  camRot: Quat,
  focalPx: number,
  cx: number,
  cy: number,
): Vec2 | null {
  const rel = vec3Sub(world, camPos);
  const local = rotateVec3ByQuat(rel, quatConjugate(camRot));
  const depth = -local[2]; // Camera looks down -Z
  if (depth <= 0.05) return null;
  const u = cx + (local[0] / depth) * focalPx;
  const v = cy - (local[1] / depth) * focalPx;
  return [u, v];
}

function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    const div = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }
  return M.map((row) => row[n]);
}

function applyAxisAngleDelta(q: Quat, dx: number, dy: number, dz: number): Quat {
  const angle = Math.hypot(dx, dy, dz);
  if (angle < 1e-10) return q;
  const s = Math.sin(angle * 0.5) / angle;
  const dq: Quat = [dx * s, dy * s, dz * s, Math.cos(angle * 0.5)];
  return quatNorm(quatMul(q, dq));
}

/**
 * Solves 6-DOF camera pose (and optionally focal length) from 4+ 2D-3D correspondences
 * using damped Levenberg-Marquardt optimization in OpenGL (+Y up, -Z forward) camera convention.
 */
export function solvePnP(
  correspondences: PnPCorrespondence[],
  opts: PnPOptions,
): PnPResult {
  if (correspondences.length < 4) {
    throw new Error('Mindestens 4 Korrespondenzpunkte (2D ↔ 3D) erforderlich.');
  }

  const w = opts.imageWidth;
  const h = opts.imageHeight;
  const cx = w * 0.5;
  const cy = h * 0.5;
  const sensorWidthMm = opts.sensorWidthMm ?? 36.0;
  const sensorHeightMm = sensorWidthMm * (h / w);

  let pos: Vec3 = opts.initialPos ? [...opts.initialPos] : [0, 1.6, 3.0];
  let rot: Quat = opts.initialRotQuat ? quatNorm(opts.initialRotQuat) : [0, 0, 0, 1];
  let focalPx = ((opts.initialFocalMm ?? 24) / sensorWidthMm) * w;

  // If no initial pose was supplied, place camera in front of 3D centroid looking toward centroid
  if (!opts.initialPos) {
    let mx = 0, my = 0, mz = 0;
    for (const c of correspondences) {
      mx += c.world[0];
      my += c.world[1];
      mz += c.world[2];
    }
    mx /= correspondences.length;
    my /= correspondences.length;
    mz /= correspondences.length;
    pos = [mx, my, mz + 4.0];
    if (!opts.initialRotQuat) {
      rot = lookAtQuat(pos, [mx, my, mz]);
    }
  }

  const estimateFocal = opts.estimateFocal ?? false;
  const paramCount = estimateFocal ? 7 : 6;

  const evalResiduals = (p: Vec3, q: Quat, fPx: number): number[] => {
    const res: number[] = [];
    for (const c of correspondences) {
      const proj = projectPoint(c.world, p, q, fPx, cx, cy);
      if (!proj) {
        res.push(500, 500);
      } else {
        res.push(proj[0] - c.pixel[0], proj[1] - c.pixel[1]);
      }
    }
    return res;
  };

  const rmse = (r: number[]) => {
    let sumSq = 0;
    for (let i = 0; i < r.length; i += 2) {
      sumSq += r[i] * r[i] + r[i + 1] * r[i + 1];
    }
    return Math.sqrt(sumSq / (r.length / 2));
  };

  let lambda = 1e-2;
  let currentRes = evalResiduals(pos, rot, focalPx);
  let currentErr = rmse(currentRes);

  for (let iter = 0; iter < 60; iter++) {
    const J: number[][] = Array.from({ length: currentRes.length }, () =>
      new Array<number>(paramCount).fill(0),
    );
    const eps = 1e-4;

    for (let j = 0; j < paramCount; j++) {
      let pPert: Vec3 = [...pos];
      let qPert: Quat = [...rot];
      let fPert = focalPx;
      const step = j === 6 ? focalPx * 1e-3 : eps;

      if (j < 3) pPert[j] += step;
      else if (j === 3) qPert = applyAxisAngleDelta(qPert, step, 0, 0);
      else if (j === 4) qPert = applyAxisAngleDelta(qPert, 0, step, 0);
      else if (j === 5) qPert = applyAxisAngleDelta(qPert, 0, 0, step);
      else fPert += step;

      const rPert = evalResiduals(pPert, qPert, fPert);
      for (let i = 0; i < currentRes.length; i++) {
        J[i][j] = (rPert[i] - currentRes[i]) / step;
      }
    }

    const H: number[][] = Array.from({ length: paramCount }, () =>
      new Array<number>(paramCount).fill(0),
    );
    const g = new Array<number>(paramCount).fill(0);

    for (let r = 0; r < currentRes.length; r++) {
      for (let a = 0; a < paramCount; a++) {
        g[a] -= J[r][a] * currentRes[r];
        for (let b = 0; b < paramCount; b++) {
          H[a][b] += J[r][a] * J[r][b];
        }
      }
    }
    for (let a = 0; a < paramCount; a++) {
      H[a][a] += lambda * (1 + H[a][a]);
    }

    const delta = solveLinearSystem(H, g);
    if (!delta) break;

    const candPos: Vec3 = [pos[0] + delta[0], pos[1] + delta[1], pos[2] + delta[2]];
    const candRot = applyAxisAngleDelta(rot, delta[3], delta[4], delta[5]);
    const candFocal = estimateFocal
      ? Math.max(w * 0.2, Math.min(w * 6, focalPx + delta[6]))
      : focalPx;

    const candRes = evalResiduals(candPos, candRot, candFocal);
    const candErr = rmse(candRes);

    if (candErr < currentErr) {
      pos = candPos;
      rot = candRot;
      focalPx = candFocal;
      currentRes = candRes;
      const improvement = currentErr - candErr;
      currentErr = candErr;
      lambda = Math.max(1e-6, lambda * 0.4);
      if (improvement < 1e-4 && currentErr < 0.05) break;
    } else {
      lambda = Math.min(1e5, lambda * 4);
    }
  }

  const focalMm = (focalPx / w) * sensorWidthMm;
  const fovVerticalDeg = focalToFovDeg(focalMm, sensorHeightMm);

  return {
    pos,
    rotQuat: rot,
    focalMm,
    fovVerticalDeg,
    reprojectionErrorPx: Number(currentErr.toFixed(3)),
  };
}

export interface PnPRansacOptions extends PnPOptions {
  iterations?: number;
  inlierThresholdPx?: number;
  minInliers?: number;
}

export interface PnPRansacResult extends PnPResult {
  inlierCount: number;
  totalCount: number;
  inlierIndices: number[];
}

/**
 * Outlier-robust PnP solver using deterministic RANSAC followed by a Levenberg-Marquardt refit on all inliers.
 */
export function solvePnPRansac(
  correspondences: PnPCorrespondence[],
  opts: PnPRansacOptions,
): PnPRansacResult {
  const n = correspondences.length;
  if (n < 4) {
    throw new Error('Mindestens 4 Korrespondenzpunkte (2D ↔ 3D) erforderlich.');
  }
  if (n <= 5) {
    const res = solvePnP(correspondences, opts);
    return {
      ...res,
      inlierCount: n,
      totalCount: n,
      inlierIndices: correspondences.map((_, i) => i),
    };
  }

  const w = opts.imageWidth;
  const h = opts.imageHeight;
  const cx = w * 0.5;
  const cy = h * 0.5;
  const sensorWidthMm = opts.sensorWidthMm ?? 36.0;
  const iterations = opts.iterations ?? 80;
  const inlierThresholdPx = opts.inlierThresholdPx ?? Math.max(8, w * 0.008);
  const minInliers = opts.minInliers ?? 4;

  // Deterministic LCG PRNG for reproducible pose estimation
  let seed = (n * 2654435761 + Math.round(w) * 40503) >>> 0;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  let bestInliers: number[] = [];
  let bestMeanErr = Number.POSITIVE_INFINITY;
  let bestHyp: PnPResult | null = null;

  for (let iter = 0; iter < iterations; iter++) {
    const picked: number[] = [];
    let guard = 0;
    while (picked.length < 4 && guard < 40) {
      guard++;
      const idx = Math.floor(nextRand() * n);
      if (!picked.includes(idx)) picked.push(idx);
    }
    if (picked.length < 4) continue;

    const subset = picked.map((i) => correspondences[i]);
    let hyp: PnPResult;
    try {
      hyp = solvePnP(subset, { ...opts, estimateFocal: false });
    } catch {
      continue;
    }

    const focalPx = (hyp.focalMm / sensorWidthMm) * w;
    if (!Number.isFinite(focalPx) || focalPx <= 1) continue;

    const inliers: number[] = [];
    let errSum = 0;
    for (let i = 0; i < n; i++) {
      const c = correspondences[i];
      const proj = projectPoint(c.world, hyp.pos, hyp.rotQuat, focalPx, cx, cy);
      if (!proj) continue;
      const err = Math.hypot(proj[0] - c.pixel[0], proj[1] - c.pixel[1]);
      if (err <= inlierThresholdPx) {
        inliers.push(i);
        errSum += err;
      }
    }

    const meanErr = inliers.length > 0 ? errSum / inliers.length : Number.POSITIVE_INFINITY;
    if (
      inliers.length > bestInliers.length
      || (inliers.length === bestInliers.length && meanErr < bestMeanErr)
    ) {
      bestInliers = inliers;
      bestMeanErr = meanErr;
      bestHyp = hyp;
    }
  }

  if (bestHyp && bestInliers.length >= minInliers) {
    const inlierCorrs = bestInliers.map((i) => correspondences[i]);
    const refit = solvePnP(inlierCorrs, {
      ...opts,
      initialPos: bestHyp.pos,
      initialRotQuat: bestHyp.rotQuat,
      initialFocalMm: opts.initialFocalMm ?? bestHyp.focalMm,
      estimateFocal: opts.estimateFocal ?? true,
    });

    const refitFocalPx = (refit.focalMm / sensorWidthMm) * w;
    const finalInliers: number[] = [];
    for (let i = 0; i < n; i++) {
      const c = correspondences[i];
      const proj = projectPoint(c.world, refit.pos, refit.rotQuat, refitFocalPx, cx, cy);
      if (!proj) continue;
      const err = Math.hypot(proj[0] - c.pixel[0], proj[1] - c.pixel[1]);
      if (err <= inlierThresholdPx) finalInliers.push(i);
    }

    return {
      ...refit,
      inlierCount: finalInliers.length > 0 ? finalInliers.length : bestInliers.length,
      totalCount: n,
      inlierIndices: finalInliers.length > 0 ? finalInliers : bestInliers,
    };
  }

  const fallback = solvePnP(correspondences, opts);
  return {
    ...fallback,
    inlierCount: n,
    totalCount: n,
    inlierIndices: correspondences.map((_, i) => i),
  };
}

/**
 * Computes a non-destructive 4x4 alignment matrix from:
 * - 3 floor points (sets plane to Y = 0 and +Y up)
 * - Optional 2 scale points with known real-world distance in meters
 * - Optional origin point & north/front direction on XZ
 */
export function computeFloorAlignmentMatrix(
  floorPoints: [Vec3, Vec3, Vec3],
  scaleRef?: { p1: Vec3; p2: Vec3; realDistanceM: number },
  northDir?: Vec3,
): Mat4Tuple {
  const [p0, p1, p2] = floorPoints;
  const e1 = vec3Sub(p1, p0);
  const e2 = vec3Sub(p2, p0);
  let normal = vec3Norm(vec3Cross(e1, e2));
  if (normal[1] < 0) {
    normal = [-normal[0], -normal[1], -normal[2]];
  }

  // Rotation quaternion mapping `normal` -> +Y [0, 1, 0]
  const up: Vec3 = [0, 1, 0];
  const cross = vec3Cross(normal, up);
  const dot = normal[0] * up[0] + normal[1] * up[1] + normal[2] * up[2];
  let alignQuat: Quat = quatNorm([cross[0], cross[1], cross[2], 1 + dot]);
  if (dot < -0.9999) {
    alignQuat = [1, 0, 0, 0];
  }

  let scale = 1.0;
  if (scaleRef && scaleRef.realDistanceM > 0.01) {
    const rawDist = vec3Dist(scaleRef.p1, scaleRef.p2);
    if (rawDist > 1e-4) {
      scale = scaleRef.realDistanceM / rawDist;
    }
  }

  if (northDir) {
    const rotatedNorth = rotateVec3ByQuat(northDir, alignQuat);
    const yaw = Math.atan2(rotatedNorth[0], -rotatedNorth[2]);
    const yawQuat: Quat = [0, Math.sin(-yaw * 0.5), 0, Math.cos(-yaw * 0.5)];
    alignQuat = quatNorm(quatMul(yawQuat, alignQuat));
  }

  const baseMat = mat4FromTRS([0, 0, 0], alignQuat, scale);
  const movedOrigin = transformPointByMat4(p0, baseMat);
  return mat4FromTRS([-movedOrigin[0], -movedOrigin[1], -movedOrigin[2]], alignQuat, scale);
}

function buildOrthonormalBasis(pts: [Vec3, Vec3, Vec3]): [Vec3, Vec3, Vec3] {
  const [p0, p1, p2] = pts;
  const e1 = vec3Norm(vec3Sub(p1, p0));
  const v2 = vec3Sub(p2, p0);
  const cross13 = vec3Cross(e1, v2);
  if (vec3Len(e1) < 1e-5 || vec3Len(cross13) < 1e-5) {
    throw new Error('Die 3 Referenzpunkte dürfen nicht auf einer Linie oder identisch liegen.');
  }
  const e3 = vec3Norm(cross13);
  const e2 = vec3Cross(e3, e1);
  return [e1, e2, e3];
}

/**
 * Computes a rigid (+ optional uniform scale) 4x4 alignment matrix mapping 3 points
 * on a source splat onto 3 corresponding points on a target/reference splat.
 */
export function computePointPairAlignmentMatrix(
  sourcePts: [Vec3, Vec3, Vec3],
  targetPts: [Vec3, Vec3, Vec3],
  estimateScale = true,
): Mat4Tuple {
  const [s0, s1, s2] = sourcePts;
  const [t0, t1, t2] = targetPts;

  const [se1, se2, se3] = buildOrthonormalBasis(sourcePts);
  const [te1, te2, te3] = buildOrthonormalBasis(targetPts);

  // R = B_target * B_source^T where columns of B are [e1, e2, e3]
  const r00 = te1[0] * se1[0] + te2[0] * se2[0] + te3[0] * se3[0];
  const r01 = te1[0] * se1[1] + te2[0] * se2[1] + te3[0] * se3[1];
  const r02 = te1[0] * se1[2] + te2[0] * se2[2] + te3[0] * se3[2];

  const r10 = te1[1] * se1[0] + te2[1] * se2[0] + te3[1] * se3[0];
  const r11 = te1[1] * se1[1] + te2[1] * se2[1] + te3[1] * se3[1];
  const r12 = te1[1] * se1[2] + te2[1] * se2[2] + te3[1] * se3[2];

  const r20 = te1[2] * se1[0] + te2[2] * se2[0] + te3[2] * se3[0];
  const r21 = te1[2] * se1[1] + te2[2] * se2[1] + te3[2] * se3[1];
  const r22 = te1[2] * se1[2] + te2[2] * se2[2] + te3[2] * se3[2];

  const rotQuat = rotationMat3ToQuat(r00, r01, r02, r10, r11, r12, r20, r21, r22);

  const sCent: Vec3 = [(s0[0] + s1[0] + s2[0]) / 3, (s0[1] + s1[1] + s2[1]) / 3, (s0[2] + s1[2] + s2[2]) / 3];
  const tCent: Vec3 = [(t0[0] + t1[0] + t2[0]) / 3, (t0[1] + t1[1] + t2[1]) / 3, (t0[2] + t1[2] + t2[2]) / 3];

  let scale = 1.0;
  if (estimateScale) {
    const sSum = vec3Dist(s0, sCent) + vec3Dist(s1, sCent) + vec3Dist(s2, sCent);
    const tSum = vec3Dist(t0, tCent) + vec3Dist(t1, tCent) + vec3Dist(t2, tCent);
    if (sSum > 1e-4) {
      scale = tSum / sSum;
    }
  }

  const rotatedSCent = rotateVec3ByQuat(sCent, rotQuat);
  const translation: Vec3 = [
    tCent[0] - rotatedSCent[0] * scale,
    tCent[1] - rotatedSCent[1] * scale,
    tCent[2] - rotatedSCent[2] * scale,
  ];
  return mat4FromTRS(translation, rotQuat, scale);
}

/**
 * Scales an existing alignment matrix uniformly around the world origin based on a 2-point reference distance.
 */
export function computeScaleAdjustedMatrix(
  currentMat: Mat4Tuple,
  p1World: Vec3,
  p2World: Vec3,
  realDistanceM: number,
): Mat4Tuple {
  const rawDist = vec3Dist(p1World, p2World);
  if (rawDist < 1e-4 || realDistanceM <= 0.01) return currentMat;
  const factor = realDistanceM / rawDist;
  const scaleMat = mat4FromTRS([0, 0, 0], [0, 0, 0, 1], factor);
  return mat4Multiply(scaleMat, currentMat);
}

/**
 * Rotates an existing alignment matrix around the world Y axis so that the vector
 * from `p1World` -> `p2World` aligns with world North / Forward (-Z).
 */
export function computeNorthAlignmentMatrix(
  currentMat: Mat4Tuple,
  p1World: Vec3,
  p2World: Vec3,
): Mat4Tuple {
  const dx = p2World[0] - p1World[0];
  const dz = p2World[2] - p1World[2];
  if (Math.hypot(dx, dz) < 1e-4) return currentMat;
  // Angle from -Z toward +X is atan2(dx, -dz); rotate by +yaw around Y to bring direction onto -Z
  const yawRad = Math.atan2(dx, -dz);
  const yawQuat: Quat = [0, Math.sin(yawRad * 0.5), 0, Math.cos(yawRad * 0.5)];
  const rotMat = mat4FromTRS([0, 0, 0], yawQuat, 1);
  return mat4Multiply(rotMat, currentMat);
}
