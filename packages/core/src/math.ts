import type { CameraKeyframe, CameraPath, Mat4Tuple, Quat, Vec3 } from './schema.js';
import { usToSec } from './time.js';

export function vec3Add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function vec3Sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function vec3Scale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function vec3Dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function vec3Cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function vec3Len(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

export function vec3Dist(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function vec3Norm(a: Vec3): Vec3 {
  const len = vec3Len(a);
  if (len < 1e-8) return [0, 0, 0];
  return [a[0] / len, a[1] / len, a[2] / len];
}

export function vec3Lerp(a: Vec3, b: Vec3, t: number): Vec3 {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

export function quatNorm(q: Quat): Quat {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (len < 1e-8) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

export function quatDot(a: Quat, b: Quat): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}

export function quatConjugate(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]];
}

export function quatMul(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatSlerp(a: Quat, b: Quat, t: number): Quat {
  const qa = quatNorm(a);
  let qb = quatNorm(b);
  let dot = quatDot(qa, qb);
  if (dot < 0) {
    qb = [-qb[0], -qb[1], -qb[2], -qb[3]];
    dot = -dot;
  }
  if (dot > 0.9995) {
    return quatNorm([
      qa[0] + (qb[0] - qa[0]) * t,
      qa[1] + (qb[1] - qa[1]) * t,
      qa[2] + (qb[2] - qa[2]) * t,
      qa[3] + (qb[3] - qa[3]) * t,
    ]);
  }
  const theta0 = Math.acos(Math.min(1, Math.max(-1, dot)));
  const theta = theta0 * t;
  const sinTheta = Math.sin(theta);
  const sinTheta0 = Math.sin(theta0);
  const s0 = Math.cos(theta) - (dot * sinTheta) / sinTheta0;
  const s1 = sinTheta / sinTheta0;
  return quatNorm([
    s0 * qa[0] + s1 * qb[0],
    s0 * qa[1] + s1 * qb[1],
    s0 * qa[2] + s1 * qb[2],
    s0 * qa[3] + s1 * qb[3],
  ]);
}

function quatLog(q: Quat): Quat {
  const n = quatNorm(q);
  const vLen = Math.hypot(n[0], n[1], n[2]);
  if (vLen < 1e-8) return [0, 0, 0, 0];
  const theta = Math.atan2(vLen, n[3]);
  const s = theta / vLen;
  return [n[0] * s, n[1] * s, n[2] * s, 0];
}

function quatExp(q: Quat): Quat {
  const theta = Math.hypot(q[0], q[1], q[2]);
  if (theta < 1e-8) return [0, 0, 0, 1];
  const s = Math.sin(theta) / theta;
  return quatNorm([q[0] * s, q[1] * s, q[2] * s, Math.cos(theta)]);
}

function ensureSameHemisphere(ref: Quat, target: Quat): Quat {
  return quatDot(ref, target) < 0
    ? [-target[0], -target[1], -target[2], -target[3]]
    : target;
}

export function computeSquadTangent(qPrev: Quat, qCurr: Quat, qNext: Quat): Quat {
  const c = quatNorm(qCurr);
  const p = ensureSameHemisphere(c, quatNorm(qPrev));
  const n = ensureSameHemisphere(c, quatNorm(qNext));
  const cInv = quatConjugate(c);
  const logPrev = quatLog(quatMul(cInv, p));
  const logNext = quatLog(quatMul(cInv, n));
  const avg: Quat = [
    -0.25 * (logPrev[0] + logNext[0]),
    -0.25 * (logPrev[1] + logNext[1]),
    -0.25 * (logPrev[2] + logNext[2]),
    0,
  ];
  return quatMul(c, quatExp(avg));
}

/**
 * Spherical Cubic Interpolation (SQUAD) across multiple keyframes for C1 rotational continuity.
 */
export function quatSquad(q0: Quat, q1: Quat, q2: Quat, q3: Quat, t: number): Quat {
  const a = quatNorm(q1);
  const b = ensureSameHemisphere(a, quatNorm(q2));
  const p0 = ensureSameHemisphere(a, quatNorm(q0));
  const p3 = ensureSameHemisphere(b, quatNorm(q3));
  const s1 = computeSquadTangent(p0, a, b);
  const s2 = computeSquadTangent(a, b, p3);
  const slerpAB = quatSlerp(a, b, t);
  const slerpS = quatSlerp(s1, s2, t);
  return quatSlerp(slerpAB, slerpS, 2 * t * (1 - t));
}

export function quatAngleDeg(a: Quat, b: Quat): number {
  const d = Math.min(1, Math.abs(quatDot(quatNorm(a), quatNorm(b))));
  return (2 * Math.acos(d) * 180) / Math.PI;
}

export function eulerDegToQuat(yawDeg: number, pitchDeg: number, rollDeg: number): Quat {
  // YXZ intrinsic order (common camera convention: yaw around Y, pitch around X, roll around Z)
  const hy = (yawDeg * Math.PI) / 360;
  const hp = (pitchDeg * Math.PI) / 360;
  const hr = (rollDeg * Math.PI) / 360;
  const cy = Math.cos(hy), sy = Math.sin(hy);
  const cp = Math.cos(hp), sp = Math.sin(hp);
  const cr = Math.cos(hr), sr = Math.sin(hr);
  return quatNorm([
    cy * sp * cr + sy * cp * sr,
    sy * cp * cr - cy * sp * sr,
    cy * cp * sr - sy * sp * cr,
    cy * cp * cr + sy * sp * sr,
  ]);
}

export function quatToEulerDeg(q: Quat): { yaw: number; pitch: number; roll: number } {
  const [x, y, z, w] = quatNorm(q);
  const sinP = Math.max(-1, Math.min(1, 2 * (w * x - y * z)));
  const pitch = Math.asin(sinP);
  const yaw = Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y));
  const roll = Math.atan2(2 * (w * z + x * y), 1 - 2 * (x * x + z * z));
  const radToDeg = 180 / Math.PI;
  return {
    yaw: yaw * radToDeg,
    pitch: pitch * radToDeg,
    roll: roll * radToDeg,
  };
}

export function lookAtQuat(pos: Vec3, target: Vec3, up: Vec3 = [0, 1, 0]): Quat {
  // Camera looks down -Z in right-handed +Y-up coordinates
  const f = vec3Norm(vec3Sub(pos, target)); // +Z backwards
  if (vec3Len(f) < 1e-6) return [0, 0, 0, 1];
  let r = vec3Norm(vec3Cross(up, f));
  if (vec3Len(r) < 1e-6) r = [1, 0, 0];
  const u = vec3Cross(f, r);
  const m00 = r[0], m01 = u[0], m02 = f[0];
  const m10 = r[1], m11 = u[1], m12 = f[1];
  const m20 = r[2], m21 = u[2], m22 = f[2];
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return quatNorm([(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s]);
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    return quatNorm([0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]);
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    return quatNorm([(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]);
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    return quatNorm([(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]);
  }
}

export function rotateVec3ByQuat(v: Vec3, q: Quat): Vec3 {
  const [qx, qy, qz, qw] = quatNorm(q);
  const [vx, vy, vz] = v;
  const ix = qw * vx + qy * vz - qz * vy;
  const iy = qw * vy + qz * vx - qx * vz;
  const iz = qw * vz + qx * vy - qy * vx;
  const iw = -qx * vx - qy * vy - qz * vz;
  return [
    ix * qw + iw * -qx + iy * -qz - iz * -qy,
    iy * qw + iw * -qy + iz * -qx - ix * -qz,
    iz * qw + iw * -qz + ix * -qy - iy * -qx,
  ];
}

export function focalToFovDeg(focalMm: number, sensorSizeMm = 20.25): number {
  if (focalMm <= 0 || sensorSizeMm <= 0) return 45;
  return (2 * Math.atan(sensorSizeMm / (2 * focalMm)) * 180) / Math.PI;
}

export function fovToFocalMm(fovDeg: number, sensorSizeMm = 20.25): number {
  const rad = (Math.max(1, Math.min(175, fovDeg)) * Math.PI) / 180;
  return sensorSizeMm / (2 * Math.tan(rad / 2));
}

export function smoothstep(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

export function cubicBezierEase(p1x: number, p1y: number, p2x: number, p2y: number, x: number): number {
  const target = Math.max(0, Math.min(1, x));
  if (target === 0 || target === 1) return target;
  let lo = 0;
  let hi = 1;
  let u = target;
  for (let i = 0; i < 16; i++) {
    u = 0.5 * (lo + hi);
    const inv = 1 - u;
    const bx = 3 * inv * inv * u * p1x + 3 * inv * u * u * p2x + u * u * u;
    if (bx < target) lo = u;
    else hi = u;
  }
  const inv = 1 - u;
  return 3 * inv * inv * u * p1y + 3 * inv * u * u * p2y + u * u * u;
}

export function evaluateCatmullRomCentripetal(
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  p3: Vec3,
  u: number,
  alpha = 0.5,
): Vec3 {
  const knotDist = (a: Vec3, b: Vec3) => {
    const d = vec3Dist(a, b);
    return Math.max(1e-4, Math.pow(d, alpha));
  };
  const t0 = 0;
  const t1 = t0 + knotDist(p0, p1);
  const t2 = t1 + knotDist(p1, p2);
  const t3 = t2 + knotDist(p2, p3);
  const t = t1 + (t2 - t1) * Math.max(0, Math.min(1, u));

  const interp = (a: Vec3, b: Vec3, ta: number, tb: number): Vec3 => {
    const denom = tb - ta;
    if (Math.abs(denom) < 1e-6) return a;
    const w = (t - ta) / denom;
    return vec3Lerp(a, b, w);
  };

  const A1 = interp(p0, p1, t0, t1);
  const A2 = interp(p1, p2, t1, t2);
  const A3 = interp(p2, p3, t2, t3);
  const B1 = interp(A1, A2, t0, t2);
  const B2 = interp(A2, A3, t1, t3);
  return interp(B1, B2, t1, t2);
}

export function evaluateCubicBezier(p0: Vec3, c0: Vec3, c1: Vec3, p1: Vec3, u: number): Vec3 {
  const t = Math.max(0, Math.min(1, u));
  const inv = 1 - t;
  const b0 = inv * inv * inv;
  const b1 = 3 * inv * inv * t;
  const b2 = 3 * inv * t * t;
  const b3 = t * t * t;
  return [
    b0 * p0[0] + b1 * c0[0] + b2 * c1[0] + b3 * p1[0],
    b0 * p0[1] + b1 * c0[1] + b2 * c1[1] + b3 * p1[1],
    b0 * p0[2] + b1 * c0[2] + b2 * c1[2] + b3 * p1[2],
  ];
}

export interface EvaluatedCameraPose {
  pos: Vec3;
  rotQuat: Quat;
  fovVerticalDeg: number;
  focalMm: number;
  sensorWidthMm: number;
}

function sampleRawSegmentPosition(
  keyframes: CameraKeyframe[],
  segIdx: number,
  u: number,
  mode: CameraPath['positionInterpolation'],
): Vec3 {
  const k1 = keyframes[segIdx];
  const k2 = keyframes[segIdx + 1];
  if (mode === 'hold') return k1.pos;
  if (mode === 'linear') return vec3Lerp(k1.pos, k2.pos, u);
  if (mode === 'cubic-bezier') {
    const dir = vec3Sub(k2.pos, k1.pos);
    const c0 = k1.bezierHandleOut ? vec3Add(k1.pos, k1.bezierHandleOut) : vec3Add(k1.pos, vec3Scale(dir, 0.33));
    const c1 = k2.bezierHandleIn ? vec3Add(k2.pos, k2.bezierHandleIn) : vec3Add(k2.pos, vec3Scale(dir, -0.33));
    return evaluateCubicBezier(k1.pos, c0, c1, k2.pos, u);
  }
  const k0 = keyframes[Math.max(0, segIdx - 1)];
  const k3 = keyframes[Math.min(keyframes.length - 1, segIdx + 2)];
  return evaluateCatmullRomCentripetal(k0.pos, k1.pos, k2.pos, k3.pos, u);
}

/**
 * Evaluates a camera path at relative time `tRelUs` using Catmull-Rom/Bezier + SQUAD + FOV interpolation.
 */
export function evaluateCameraPath(path: CameraPath, tRelUs: number): EvaluatedCameraPose {
  const sorted = [...path.keyframes].sort((a, b) => a.tRelUs - b.tRelUs);
  if (sorted.length === 0) {
    return {
      pos: [0, 1.6, 3],
      rotQuat: [0, 0, 0, 1],
      fovVerticalDeg: 45,
      focalMm: 24,
      sensorWidthMm: 36,
    };
  }
  if (sorted.length === 1 || tRelUs <= sorted[0].tRelUs) {
    const k = sorted[0];
    const rot = k.lookAt ? lookAtQuat(k.pos, k.lookAt) : quatNorm(k.rotQuat);
    return {
      pos: k.pos,
      rotQuat: rot,
      fovVerticalDeg: k.fovVerticalDeg,
      focalMm: k.focalMm,
      sensorWidthMm: k.sensorWidthMm,
    };
  }
  const last = sorted[sorted.length - 1];
  if (tRelUs >= last.tRelUs) {
    const rot = last.lookAt ? lookAtQuat(last.pos, last.lookAt) : quatNorm(last.rotQuat);
    return {
      pos: last.pos,
      rotQuat: rot,
      fovVerticalDeg: last.fovVerticalDeg,
      focalMm: last.focalMm,
      sensorWidthMm: last.sensorWidthMm,
    };
  }

  let segIdx = 0;
  for (let i = 0; i < sorted.length - 1; i++) {
    if (tRelUs >= sorted[i].tRelUs && tRelUs <= sorted[i + 1].tRelUs) {
      segIdx = i;
      break;
    }
  }

  const k0 = sorted[Math.max(0, segIdx - 1)];
  const k1 = sorted[segIdx];
  const k2 = sorted[segIdx + 1];
  const k3 = sorted[Math.min(sorted.length - 1, segIdx + 2)];

  const span = Math.max(1, k2.tRelUs - k1.tRelUs);
  const rawU = Math.max(0, Math.min(1, (tRelUs - k1.tRelUs) / span));
  const easedU = k1.easingOut
    ? cubicBezierEase(k1.easingOut[0], k1.easingOut[1], k1.easingOut[2], k1.easingOut[3], rawU)
    : rawU;

  // Arc-length reparameterization if constantSpeed is enabled
  let posU = easedU;
  if (path.constantSpeed && path.positionInterpolation !== 'hold') {
    const samples = 24;
    const cumLen = new Float64Array(samples + 1);
    let prev = sampleRawSegmentPosition(sorted, segIdx, 0, path.positionInterpolation);
    for (let s = 1; s <= samples; s++) {
      const cur = sampleRawSegmentPosition(sorted, segIdx, s / samples, path.positionInterpolation);
      cumLen[s] = cumLen[s - 1] + vec3Dist(prev, cur);
      prev = cur;
    }
    const totalLen = cumLen[samples];
    if (totalLen > 1e-5) {
      const targetLen = easedU * totalLen;
      for (let s = 1; s <= samples; s++) {
        if (cumLen[s] >= targetLen) {
          const segLen = Math.max(1e-6, cumLen[s] - cumLen[s - 1]);
          const frac = (targetLen - cumLen[s - 1]) / segLen;
          posU = ((s - 1) + frac) / samples;
          break;
        }
      }
    }
  }

  const pos = sampleRawSegmentPosition(sorted, segIdx, posU, path.positionInterpolation);

  let rotQuat: Quat;
  if (k1.lookAt && k2.lookAt) {
    const target = vec3Lerp(k1.lookAt, k2.lookAt, easedU);
    rotQuat = lookAtQuat(pos, target);
  } else if (path.rotationInterpolation === 'squad') {
    rotQuat = quatSquad(k0.rotQuat, k1.rotQuat, k2.rotQuat, k3.rotQuat, easedU);
  } else {
    rotQuat = quatSlerp(k1.rotQuat, k2.rotQuat, easedU);
  }

  // Always interpolate in field-of-view space rather than linear mm so zooms feel smooth
  const fovVerticalDeg = k1.fovVerticalDeg + (k2.fovVerticalDeg - k1.fovVerticalDeg) * easedU;
  const sensorWidthMm = k1.sensorWidthMm + (k2.sensorWidthMm - k1.sensorWidthMm) * easedU;
  const sensorHeightMm = (k1.sensorHeightMm ?? sensorWidthMm * (9 / 16));
  const focalMm = fovToFocalMm(fovVerticalDeg, sensorHeightMm);

  return { pos, rotQuat, fovVerticalDeg, focalMm, sensorWidthMm };
}

export interface PathDynamicsReport {
  maxSpeedMs: number;
  maxAngularDegS: number;
  warnings: Array<{ tRelUs: number; speedMs: number; angularDegS: number }>;
}

export function computePathDynamics(
  path: CameraPath,
  speedLimitMs = 1.5,
  angularLimitDegS = 60,
): PathDynamicsReport {
  const sorted = [...path.keyframes].sort((a, b) => a.tRelUs - b.tRelUs);
  if (sorted.length < 2) {
    return { maxSpeedMs: 0, maxAngularDegS: 0, warnings: [] };
  }
  const start = sorted[0].tRelUs;
  const end = sorted[sorted.length - 1].tRelUs;
  const stepUs = 100_000; // 0.1 s resolution
  let maxSpeedMs = 0;
  let maxAngularDegS = 0;
  const warnings: PathDynamicsReport['warnings'] = [];

  let prevPose = evaluateCameraPath(path, start);
  for (let t = start + stepUs; t <= end; t += stepUs) {
    const curPose = evaluateCameraPath(path, t);
    const dt = usToSec(stepUs);
    const speedMs = vec3Dist(prevPose.pos, curPose.pos) / dt;
    const angularDegS = quatAngleDeg(prevPose.rotQuat, curPose.rotQuat) / dt;
    maxSpeedMs = Math.max(maxSpeedMs, speedMs);
    maxAngularDegS = Math.max(maxAngularDegS, angularDegS);
    if (speedMs > speedLimitMs || angularDegS > angularLimitDegS) {
      warnings.push({ tRelUs: t, speedMs, angularDegS });
    }
    prevPose = curPose;
  }

  return { maxSpeedMs, maxAngularDegS, warnings };
}

export function transformPointByMat4(p: Vec3, m: Mat4Tuple): Vec3 {
  const x = p[0], y = p[1], z = p[2];
  const w = m[3] * x + m[7] * y + m[11] * z + m[15] || 1;
  return [
    (m[0] * x + m[4] * y + m[8] * z + m[12]) / w,
    (m[1] * x + m[5] * y + m[9] * z + m[13]) / w,
    (m[2] * x + m[6] * y + m[10] * z + m[14]) / w,
  ];
}

export function mat4FromTRS(translation: Vec3, rotQuat: Quat, scale: number): Mat4Tuple {
  const [x, y, z, w] = quatNorm(rotQuat);
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;

  return [
    (1 - (yy + zz)) * scale, (xy + wz) * scale, (xz - wy) * scale, 0,
    (xy - wz) * scale, (1 - (xx + zz)) * scale, (yz + wx) * scale, 0,
    (xz + wy) * scale, (yz - wx) * scale, (1 - (xx + yy)) * scale, 0,
    translation[0], translation[1], translation[2], 1,
  ];
}

export function mat4Multiply(a: Mat4Tuple, b: Mat4Tuple): Mat4Tuple {
  const out = new Array<number>(16).fill(0) as Mat4Tuple;
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

export function rotationMat3ToQuat(
  m00: number, m01: number, m02: number,
  m10: number, m11: number, m12: number,
  m20: number, m21: number, m22: number,
): Quat {
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return quatNorm([(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s]);
  }
  if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    return quatNorm([0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]);
  }
  if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    return quatNorm([(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]);
  }
  const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
  return quatNorm([(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]);
}

export function decomposeMat4ToTRS(m: Mat4Tuple): {
  pos: Vec3;
  yaw: number;
  pitch: number;
  roll: number;
  scale: number;
  rotQuat: Quat;
} {
  const sx = Math.hypot(m[0], m[1], m[2]) || 1;
  const sy = Math.hypot(m[4], m[5], m[6]) || 1;
  const sz = Math.hypot(m[8], m[9], m[10]) || 1;
  const scale = (sx + sy + sz) / 3;

  const rotQuat = rotationMat3ToQuat(
    m[0] / sx, m[4] / sy, m[8] / sz,
    m[1] / sx, m[5] / sy, m[9] / sz,
    m[2] / sx, m[6] / sy, m[10] / sz,
  );
  const euler = quatToEulerDeg(rotQuat);
  return {
    pos: [m[12], m[13], m[14]],
    yaw: euler.yaw,
    pitch: euler.pitch,
    roll: euler.roll,
    scale,
    rotQuat,
  };
}

/**
 * Transforms a camera pose (position + orientation quaternion) by a rigid/uniform-scale 4x4 alignment matrix.
 */
export function transformCameraPoseByMat4(
  pos: Vec3,
  rotQuat: Quat,
  mat4: Mat4Tuple,
): { pos: Vec3; rotQuat: Quat } {
  const { rotQuat: alignRot } = decomposeMat4ToTRS(mat4);
  return {
    pos: transformPointByMat4(pos, mat4),
    rotQuat: quatNorm(quatMul(alignRot, quatNorm(rotQuat))),
  };
}

/**
 * Projects a 3D world point into normalized viewport coordinates [0..1] for 3D-anchored HUD elements (Hotspots, Measure).
 */
export function projectWorldToScreen(
  worldPos: Vec3,
  camPos: Vec3,
  camRot: Quat,
  fovVerticalDeg: number,
  aspect: number,
): { x: number; y: number; visible: boolean; depth: number } {
  const rel = vec3Sub(worldPos, camPos);
  const local = rotateVec3ByQuat(rel, quatConjugate(quatNorm(camRot)));
  const depth = -local[2];
  if (depth <= 0.05) {
    return { x: -1, y: -1, visible: false, depth };
  }
  const tanHalfV = Math.tan((Math.max(5, Math.min(170, fovVerticalDeg)) * Math.PI) / 360);
  const tanHalfH = tanHalfV * Math.max(0.1, aspect);
  const ndcX = local[0] / (depth * tanHalfH);
  const ndcY = local[1] / (depth * tanHalfV);
  const x = ndcX * 0.5 + 0.5;
  const y = 0.5 - ndcY * 0.5;
  const visible = x >= -0.05 && x <= 1.05 && y >= -0.05 && y <= 1.05;
  return { x, y, visible, depth };
}

/**
 * Finds the nearest sentence boundary before `timeUs` (or rewinds by `fallbackRewindUs`)
 * so speech resumes at natural phrasing instead of mid-word.
 */
export function findPreviousSentenceBoundaryUs(
  boundariesUs: number[] | undefined,
  timeUs: number,
  fallbackRewindUs = 1_500_000,
): number {
  if (boundariesUs && boundariesUs.length > 0) {
    const sorted = [...boundariesUs].sort((a, b) => a - b);
    let candidate = 0;
    for (const b of sorted) {
      if (b <= timeUs + 150_000) candidate = b;
      else break;
    }
    if (timeUs - candidate <= 6_000_000) {
      return Math.max(0, candidate);
    }
  }
  return Math.max(0, timeUs - fallbackRewindUs);
}
