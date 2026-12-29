import type { Vec2, Vec3, WalkableArea } from './schema.js';
import { vec3Dist } from './math.js';

export function isPointInPolygonXZ(x: number, z: number, polygon: Vec2[]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0], zi = polygon[i][1];
    const xj = polygon[j][0], zj = polygon[j][1];
    const intersect =
      zi > z !== zj > z &&
      x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function isPointInWalkableArea(x: number, z: number, area: WalkableArea): boolean {
  if (!isPointInPolygonXZ(x, z, area.outerPolygonXZ)) return false;
  if (area.holesXZ) {
    for (const hole of area.holesXZ) {
      if (isPointInPolygonXZ(x, z, hole)) return false;
    }
  }
  return true;
}

function closestPointOnSegment2D(px: number, pz: number, a: Vec2, b: Vec2): Vec2 {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-10) return a;
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / lenSq));
  return [a[0] + t * dx, a[1] + t * dz];
}

export function clampPointToPolygonBoundaryXZ(x: number, z: number, area: WalkableArea): Vec2 {
  const polygons = [area.outerPolygonXZ, ...(area.holesXZ ?? [])];
  let best: Vec2 = [x, z];
  let bestDist = Infinity;
  for (const poly of polygons) {
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      const cp = closestPointOnSegment2D(x, z, a, b);
      const d = Math.hypot(cp[0] - x, cp[1] - z);
      if (d < bestDist) {
        bestDist = d;
        best = cp;
      }
    }
  }
  // Nudge slightly inward toward polygon centroid / away from boundary
  const dx = best[0] - x;
  const dz = best[1] - z;
  const d = Math.hypot(dx, dz);
  if (d > 1e-6) {
    const nudgeX = best[0] - (dx / d) * 0.02;
    const nudgeZ = best[1] - (dz / d) * 0.02;
    if (isPointInWalkableArea(nudgeX, nudgeZ, area)) {
      return [nudgeX, nudgeZ];
    }
  }
  return best;
}

/**
 * Resolves free-roam movement with smooth sliding along walkable boundaries and height clamping.
 */
export function resolveSlidingCollision(prevPos: Vec3, nextPos: Vec3, area?: WalkableArea): Vec3 {
  if (!area) return nextPos;

  const clampedY = Math.max(area.minHeightM, Math.min(area.maxHeightM, nextPos[1]));
  if (isPointInWalkableArea(nextPos[0], nextPos[2], area)) {
    return [nextPos[0], clampedY, nextPos[2]];
  }

  // Try sliding along X or Z independently first for smooth wall sliding
  if (isPointInWalkableArea(nextPos[0], prevPos[2], area)) {
    return [nextPos[0], clampedY, prevPos[2]];
  }
  if (isPointInWalkableArea(prevPos[0], nextPos[2], area)) {
    return [prevPos[0], clampedY, nextPos[2]];
  }

  // Fallback: project onto closest valid boundary point
  const [bx, bz] = clampPointToPolygonBoundaryXZ(nextPos[0], nextPos[2], area);
  if (isPointInWalkableArea(bx, bz, area)) {
    return [bx, clampedY, bz];
  }
  return [prevPos[0], clampedY, prevPos[2]];
}

export function clampPitchDeg(pitchDeg: number, area?: WalkableArea): number {
  if (!area) return Math.max(-85, Math.min(85, pitchDeg));
  const [minP, maxP] = area.pitchLimitDeg;
  return Math.max(minP, Math.min(maxP, pitchDeg));
}

function segmentsIntersect2D(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const ccw = (p1: Vec2, p2: Vec2, p3: Vec2) =>
    (p3[1] - p1[1]) * (p2[0] - p1[0]) > (p2[1] - p1[1]) * (p3[0] - p1[0]);
  return ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d);
}

/**
 * Checks whether the straight XZ line between `a` and `b` stays completely inside `area`.
 */
export function hasLineOfSightXZ(a: Vec2, b: Vec2, area: WalkableArea): boolean {
  const samples = 12;
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const x = a[0] + (b[0] - a[0]) * t;
    const z = a[1] + (b[1] - a[1]) * t;
    if (!isPointInWalkableArea(x, z, area)) return false;
  }
  const polygons = [area.outerPolygonXZ, ...(area.holesXZ ?? [])];
  for (const poly of polygons) {
    for (let i = 0; i < poly.length; i++) {
      const c = poly[i];
      const d = poly[(i + 1) % poly.length];
      if (segmentsIntersect2D(a, b, c, d)) {
        // Ignore exact endpoint touch
        const nearEnd =
          Math.hypot(a[0] - c[0], a[1] - c[1]) < 1e-3 ||
          Math.hypot(a[0] - d[0], a[1] - d[1]) < 1e-3 ||
          Math.hypot(b[0] - c[0], b[1] - c[1]) < 1e-3 ||
          Math.hypot(b[0] - d[0], b[1] - d[1]) < 1e-3;
        if (!nearEnd) return false;
      }
    }
  }
  return true;
}

export interface ReturnPathPlan {
  mode: 'spline' | 'astar' | 'fade';
  points: Vec3[];
  durationUs: number;
}

/**
 * Plans a collision-free return path from the user's free-roam pose back to the paused tour pose.
 * 1) Direct line of sight -> smooth spline (0.8-1.5s)
 * 2) Obstacles in between -> 2D A* visibility graph around polygon/hole corners
 * 3) Too far or unreachable -> clean 0.5s fade teleport
 */
export function planReturnPath(fromPos: Vec3, toPos: Vec3, area?: WalkableArea): ReturnPathPlan {
  const directDist = vec3Dist(fromPos, toPos);
  if (!area || hasLineOfSightXZ([fromPos[0], fromPos[2]], [toPos[0], toPos[2]], area)) {
    const durationSec = Math.max(0.8, Math.min(1.5, directDist / 2.2));
    return {
      mode: 'spline',
      points: [fromPos, toPos],
      durationUs: Math.round(durationSec * 1_000_000),
    };
  }

  // Build visibility graph over nudged vertices of outer polygon and holes
  const nodes: Vec2[] = [[fromPos[0], fromPos[2]], [toPos[0], toPos[2]]];
  const polygons = [area.outerPolygonXZ, ...(area.holesXZ ?? [])];
  for (const poly of polygons) {
    // Compute centroid to nudge vertices slightly inside valid space
    let cx = 0, cz = 0;
    for (const v of poly) {
      cx += v[0];
      cz += v[1];
    }
    cx /= Math.max(1, poly.length);
    cz /= Math.max(1, poly.length);

    for (const v of poly) {
      const dx = v[0] - cx;
      const dz = v[1] - cz;
      const len = Math.hypot(dx, dz) || 1;
      const isOuter = poly === area.outerPolygonXZ;
      const sign = isOuter ? -0.08 : 0.08;
      const candidate: Vec2 = [v[0] + (dx / len) * sign, v[1] + (dz / len) * sign];
      if (isPointInWalkableArea(candidate[0], candidate[1], area)) {
        nodes.push(candidate);
      }
    }
  }

  // A* search from node 0 to node 1
  const n = nodes.length;
  const gScore = new Array<number>(n).fill(Infinity);
  const fScore = new Array<number>(n).fill(Infinity);
  const cameFrom = new Array<number>(n).fill(-1);
  const open = new Set<number>([0]);
  gScore[0] = 0;
  fScore[0] = Math.hypot(nodes[1][0] - nodes[0][0], nodes[1][1] - nodes[0][1]);

  while (open.size > 0) {
    let current = -1;
    let bestF = Infinity;
    for (const idx of open) {
      if (fScore[idx] < bestF) {
        bestF = fScore[idx];
        current = idx;
      }
    }
    if (current === 1) {
      const path2D: Vec2[] = [];
      let c = 1;
      while (c !== -1) {
        path2D.unshift(nodes[c]);
        c = cameFrom[c];
      }
      const totalLen = gScore[1];
      if (totalLen > 18) {
        return { mode: 'fade', points: [fromPos, toPos], durationUs: 500_000 };
      }
      const points: Vec3[] = path2D.map((p, idx) => {
        const frac = idx / Math.max(1, path2D.length - 1);
        return [p[0], fromPos[1] + (toPos[1] - fromPos[1]) * frac, p[1]];
      });
      const durationSec = Math.max(0.8, Math.min(1.6, totalLen / 2.2));
      return { mode: 'astar', points, durationUs: Math.round(durationSec * 1_000_000) };
    }
    open.delete(current);

    for (let next = 0; next < n; next++) {
      if (next === current) continue;
      if (!hasLineOfSightXZ(nodes[current], nodes[next], area)) continue;
      const dist = Math.hypot(nodes[next][0] - nodes[current][0], nodes[next][1] - nodes[current][1]);
      const tentative = gScore[current] + dist;
      if (tentative < gScore[next]) {
        cameFrom[next] = current;
        gScore[next] = tentative;
        fScore[next] = tentative + Math.hypot(nodes[1][0] - nodes[next][0], nodes[1][1] - nodes[next][1]);
        open.add(next);
      }
    }
  }

  return { mode: 'fade', points: [fromPos, toPos], durationUs: 500_000 };
}
