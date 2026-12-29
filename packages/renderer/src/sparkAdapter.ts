import * as THREE from 'three';
import {
  dyno,
  PackedSplats,
  SparkRenderer,
  SplatFileType,
  SplatMesh,
  transcodeSpz,
  type GsplatModifier,
} from '@sparkjsdev/spark';
import {
  DEFAULT_COLOR_MATCH,
  type ColorMatch,
  type Mat4Tuple,
  type SplatTransitionEffect,
  type Vec3,
} from '@splatstage/core';
import type {
  CameraPoseInput,
  DebugMarker3D,
  RendererStats,
  SplatBounds,
  SplatLoadOptions,
  SplatRendererAdapter,
} from './adapter.js';

interface LoadedSplatEntry {
  id: string;
  mesh: SplatMesh;
  group: THREE.Group;
  objectUrl?: string;
  sourceKey?: string;
  lastModifierEpoch: number;
}

interface CachedPackedSplatData {
  packedArray: Uint32Array | null;
  numSplats: number;
  maxSplats: number;
  splatEncoding: PackedSplats['splatEncoding'];
  extra: Record<string, unknown>;
  lod?: boolean | 'quality';
  nonLod?: boolean;
  lodSplats?: CachedPackedSplatData;
}

const MAX_DECODED_SPLAT_CACHE = 6;
const decodedSplatCache = new Map<string, CachedPackedSplatData>();
const inFlightSplatDecodes = new Map<string, Promise<CachedPackedSplatData | null>>();

function extractCpuExtra(extra: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (k.endsWith('Texture')) continue;
    if (v instanceof THREE.Texture) continue;
    if (v && typeof v === 'object' && 'value' in v && (v as { value?: unknown }).value instanceof THREE.Texture) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

function snapshotPackedSplats(ps: PackedSplats): CachedPackedSplatData {
  return {
    packedArray: ps.packedArray,
    numSplats: ps.numSplats,
    maxSplats: ps.maxSplats,
    splatEncoding: { ...ps.splatEncoding },
    extra: extractCpuExtra(ps.extra as Record<string, unknown>),
    lod: ps.lod,
    nonLod: ps.nonLod,
    lodSplats: ps.lodSplats ? snapshotPackedSplats(ps.lodSplats) : undefined,
  };
}

function instantiatePackedSplats(snap: CachedPackedSplatData): PackedSplats {
  const lodSplats = snap.lodSplats ? instantiatePackedSplats(snap.lodSplats) : undefined;
  return new PackedSplats({
    ...(snap.packedArray ? { packedArray: snap.packedArray } : {}),
    numSplats: snap.numSplats,
    maxSplats: snap.maxSplats,
    splatEncoding: { ...snap.splatEncoding },
    extra: { ...snap.extra },
    lod: snap.lod,
    nonLod: snap.nonLod,
    lodSplats,
  });
}

function touchDecodedCache(key: string, data: CachedPackedSplatData): void {
  if (decodedSplatCache.has(key)) {
    decodedSplatCache.delete(key);
  }
  decodedSplatCache.set(key, data);
  while (decodedSplatCache.size > MAX_DECODED_SPLAT_CACHE) {
    const oldestKey = decodedSplatCache.keys().next().value;
    if (oldestKey === undefined) break;
    decodedSplatCache.delete(oldestKey);
  }
}

export function clearDecodedSplatCache(): void {
  decodedSplatCache.clear();
}

function mapFormat(fmt?: SplatLoadOptions['format']): SplatFileType | undefined {
  switch (fmt) {
    case 'ply':
      return SplatFileType.PLY;
    case 'spz':
      return SplatFileType.SPZ;
    case 'splat':
      return SplatFileType.SPLAT;
    case 'ksplat':
      return SplatFileType.KSPLAT;
    case 'sog':
      return SplatFileType.PCSOGSZIP;
    case 'rad':
      return SplatFileType.RAD;
    default:
      return undefined;
  }
}

function kelvinAndTintToRgbMultiplier(kelvin: number, tint = 0): [number, number, number] {
  // Normalized relative to 5500K neutral daylight
  const delta = Math.max(-2500, Math.min(2500, kelvin - 5500)) / 2500;
  const tShift = Math.max(-1, Math.min(1, tint));
  const r = 1.0 + delta * 0.14 + tShift * 0.06;
  const g = 1.0 - tShift * 0.1;
  const b = 1.0 - delta * 0.16 + tShift * 0.06;
  return [Math.max(0.55, r), Math.max(0.55, g), Math.max(0.55, b)];
}

/**
 * Optimizes a raw splat (`.ply`, `.spz`, `.splat`, `.ksplat`, `.sog`) into a pruned SPZ
 * with configurable SH degree (0 for Lite, 1 for High) and alpha pruning (`opacityThreshold: 0.02`).
 */
export async function optimizeSplatToSpz(
  fileBytes: Uint8Array,
  format: SplatLoadOptions['format'],
  options: { maxSh?: 0 | 1 | 2 | 3; opacityThreshold?: number } = {},
): Promise<{ fileBytes: Uint8Array; clippedCount: number }> {
  const res = await transcodeSpz({
    inputs: [
      {
        fileBytes,
        fileType: mapFormat(format),
      },
    ],
    maxSh: options.maxSh ?? 0,
    opacityThreshold: options.opacityThreshold ?? 0.02,
    fractionalBits: 12,
    version: 2,
  });
  const out = res.fileBytes instanceof Uint8Array ? res.fileBytes : new Uint8Array(res.fileBytes);
  return { fileBytes: out, clippedCount: res.clippedCount ?? 0 };
}

interface TransitionPerfProfile {
  tier: 'high' | 'mid' | 'low';
  initialScale: number;
  minScale: number;
  slowMs: number;
  fastMs: number;
}

function detectTransitionPerfProfile(
  gl?: WebGLRenderingContext | WebGL2RenderingContext | null,
): TransitionPerfProfile {
  const high: TransitionPerfProfile = { tier: 'high', initialScale: 1.0, minScale: 0.78, slowMs: 28, fastMs: 14 };
  const mid: TransitionPerfProfile = { tier: 'mid', initialScale: 1.0, minScale: 0.65, slowMs: 26, fastMs: 13 };
  const low: TransitionPerfProfile = { tier: 'low', initialScale: 0.80, minScale: 0.50, slowMs: 24, fastMs: 12 };

  if (typeof navigator === 'undefined') return mid;

  const ua = navigator.userAgent || '';
  const isMobile = /android|iphone|ipad|ipod/i.test(ua);
  const cores = navigator.hardwareConcurrency ?? 4;
  const deviceMemory = (navigator as { deviceMemory?: number }).deviceMemory ?? 8;

  let rendererStr = '';
  if (gl) {
    try {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) {
        const val = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        if (typeof val === 'string') rendererStr = val;
      }
    } catch {
      // Ignore restricted WebGL debug info
    }
  }

  if (isMobile || /swiftshader|llvmpipe|software/i.test(rendererStr) || cores < 4 || deviceMemory <= 2) {
    return low;
  }
  if (/apple m\d|nvidia|geforce|rtx|gtx|radeon rx|radeon pro|arc\b/i.test(rendererStr) || cores >= 8) {
    return high;
  }
  if (/intel|uhd|iris|integrated/i.test(rendererStr) || cores >= 4) {
    return mid;
  }
  return mid;
}

export class SparkSplatAdapter implements SplatRendererAdapter {
  public readonly backendName = 'spark-webgl2' as const;

  private renderer: THREE.WebGLRenderer | null = null;
  private scene = new THREE.Scene();
  private perspectiveCamera = new THREE.PerspectiveCamera(45, 16 / 9, 0.05, 500);
  private orthoCamera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.05, 200);
  private useOrtho = false;

  private spark: SparkRenderer | null = null;
  private entries = new Map<string, LoadedSplatEntry>();
  private activeSplatId: string | null = null;
  private visibleSplatIds: Set<string> | null = null;
  private maxLoadedSplats = 2;
  private splatBudget = 620_000;
  private maxSh: 0 | 1 | 2 | 3 = 1;
  private raycaster = new THREE.Raycaster();
  private helpersGroup = new THREE.Group();
  private markersGroup = new THREE.Group();
  private onDirtyCb?: () => void;
  private initPromise: Promise<void> | null = null;
  private disposed = false;

  private uSliceEnabled = dyno.dynoFloat(0.0, 'uSliceEnabled');
  private uSliceMaxY = dyno.dynoFloat(1.8, 'uSliceMaxY');
  private uExposure = dyno.dynoFloat(1.0, 'uExposure');
  private uContrast = dyno.dynoFloat(1.0, 'uContrast');
  private uSaturation = dyno.dynoFloat(1.0, 'uSaturation');
  private uGammaInv = dyno.dynoFloat(1.0, 'uGammaInv');
  private uWbTint = dyno.dynoVec3(new THREE.Vector3(1, 1, 1), 'uWbTint');
  private uHeatmapEnabled = dyno.dynoFloat(0.0, 'uHeatmapEnabled');
  private uTransMode = dyno.dynoFloat(0.0, 'uTransMode');
  private uTransProgress = dyno.dynoFloat(1.0, 'uTransProgress');
  private uTransCamPos = dyno.dynoVec3(new THREE.Vector3(0, 1.6, 3), 'uTransCamPos');
  private uTransMaxDist = dyno.dynoFloat(40.0, 'uTransMaxDist');
  private uTransBoundsCenter = dyno.dynoVec3(new THREE.Vector3(0, 1, 0), 'uTransBoundsCenter');
  private uTransBoundsMinY = dyno.dynoFloat(-2.0, 'uTransBoundsMinY');
  private uTransBoundsMaxY = dyno.dynoFloat(6.0, 'uTransBoundsMaxY');
  private uTransBoundsRadius = dyno.dynoFloat(12.0, 'uTransBoundsRadius');
  private cachedSplatBounds = new Map<string, SplatBounds>();
  private lastTransMode = 0;
  private lastTransProgress = 1;
  private worldModifierEpoch = 0;
  private transitionLodActive = false;
  private perfProfile: TransitionPerfProfile = { tier: 'high', initialScale: 1.0, minScale: 0.78, slowMs: 28, fastMs: 14 };
  private transitionQualityScale = 1.0;
  private lastAppliedLodCount = 0;
  private emaTransitionRenderMs = 0;
  private slowTransFrames = 0;
  private fastTransFrames = 0;

  private worldModifier: GsplatModifier;
  private width = 1280;
  private height = 720;

  constructor() {
    // Runs as a WORLD modifier (after alignmentMatrix4x4!) so Height-Slice operates in aligned +Y-up meters
    this.worldModifier = dyno.dynoBlock(
      { gsplat: dyno.Gsplat },
      { gsplat: dyno.Gsplat },
      ({ gsplat }) => {
        if (!gsplat) throw new Error('gsplat input is required');
        const { center, scales, rgb, opacity, y } = dyno.splitGsplat(gsplat).outputs;

        // 1. World-space Height-Slice (cuts off ceiling for clean Top-Down floorplan view)
        const sliceActive = dyno.greaterThan(this.uSliceEnabled, dyno.dynoConst('float', 0.5));
        const belowMaxY = dyno.lessThanEqual(y, this.uSliceMaxY);
        const sliceKeep = dyno.select(
          sliceActive,
          dyno.select(belowMaxY, dyno.dynoConst('float', 1.0), dyno.dynoConst('float', 0.0)),
          dyno.dynoConst('float', 1.0),
        );
        const slicedOpacity = dyno.mul(opacity, sliceKeep);

        // 2. Real-time Color Match (White Balance + Tint, Exposure EV, Contrast, Saturation, Gamma)
        const wbRgb = dyno.mul(rgb, this.uWbTint);
        const exposedRgb = dyno.mul(wbRgb, this.uExposure);
        const half = dyno.dynoConst('vec3', [0.5, 0.5, 0.5]);
        const contrasted = dyno.add(half, dyno.mul(dyno.sub(exposedRgb, half), this.uContrast));
        const lumaWeights = dyno.dynoConst('vec3', [0.2126, 0.7152, 0.0722]);
        const lumaVal = dyno.dot(contrasted, lumaWeights);
        const lumaVec = dyno.mul(dyno.dynoConst('vec3', [1.0, 1.0, 1.0]), lumaVal);
        const satRgb = dyno.clamp(
          dyno.mix(lumaVec, contrasted, this.uSaturation),
          dyno.dynoConst('float', 0.0001),
          dyno.dynoConst('float', 1.0),
        );
        const gammaExp = dyno.mul(dyno.dynoConst('vec3', [1.0, 1.0, 1.0]), this.uGammaInv);
        const gradedRgb = dyno.clamp(
          dyno.pow(satRgb, gammaExp),
          dyno.dynoConst('float', 0.0),
          dyno.dynoConst('float', 1.0),
        );

        // 3. Optional Splat-Density / Scale Heatmap (Workspace 1 QA check: green = dense detail, red = coarse/sparse)
        const sLen = dyno.length(scales);
        const sparseFactor = dyno.smoothstep(
          dyno.dynoConst('float', 0.025),
          dyno.dynoConst('float', 0.16),
          sLen,
        );
        const heatColor = dyno.mix(
          dyno.dynoConst('vec3', [0.1, 0.85, 0.45]),
          dyno.dynoConst('vec3', [0.98, 0.25, 0.15]),
          sparseFactor,
        );
        const heatActive = dyno.greaterThan(this.uHeatmapEnabled, dyno.dynoConst('float', 0.5));
        const finalRgb = dyno.select(
          heatActive,
          dyno.mix(gradedRgb, heatColor, dyno.dynoConst('float', 0.78)),
          gradedRgb,
        );

        // 4. Per-Splat 3D GPU Transition Effects (radial-edges / splat-fly-in / depth-lidar / point-cloud-bloom / monochrome-topdown / cyan-shockwave / animus-materialize)
        const transDyno = dyno.dyno({
          inTypes: {
            center: 'vec3',
            scales: 'vec3',
            rgb: 'vec3',
            opacity: 'float',
            mode: 'float',
            progress: 'float',
            camPos: 'vec3',
            maxDist: 'float',
            boundsCenter: 'vec3',
            boundsMinY: 'float',
            boundsMaxY: 'float',
            boundsRadius: 'float',
          },
          outTypes: {
            outCenter: 'vec3',
            outScales: 'vec3',
            outRgb: 'vec3',
            outOpacity: 'float',
          },
          inputs: {
            center,
            scales,
            rgb: finalRgb,
            opacity: slicedOpacity,
            mode: this.uTransMode,
            progress: this.uTransProgress,
            camPos: this.uTransCamPos,
            maxDist: this.uTransMaxDist,
            boundsCenter: this.uTransBoundsCenter,
            boundsMinY: this.uTransBoundsMinY,
            boundsMaxY: this.uTransBoundsMaxY,
            boundsRadius: this.uTransBoundsRadius,
          },
          globals: () => [
            dyno.unindent(`
              float ssHash13(vec3 p) {
                p = fract(p * 0.1031);
                p += dot(p, p.zyx + 31.32);
                return fract((p.x + p.y) * p.z);
              }
              vec3 ssHash33(vec3 p) {
                p = fract(p * vec3(0.1031, 0.1030, 0.0973));
                p += dot(p, p.yxz + 33.33);
                return fract((p.xxy + p.yxx) * p.zyx) * 2.0 - 1.0;
              }
              float ssNoise3(vec3 p) {
                vec3 i = floor(p);
                vec3 f = fract(p);
                f = f * f * (3.0 - 2.0 * f);
                float n000 = ssHash13(i + vec3(0.0, 0.0, 0.0));
                float n100 = ssHash13(i + vec3(1.0, 0.0, 0.0));
                float n010 = ssHash13(i + vec3(0.0, 1.0, 0.0));
                float n110 = ssHash13(i + vec3(1.0, 1.0, 0.0));
                float n001 = ssHash13(i + vec3(0.0, 0.0, 1.0));
                float n101 = ssHash13(i + vec3(1.0, 0.0, 1.0));
                float n011 = ssHash13(i + vec3(0.0, 1.0, 1.0));
                float n111 = ssHash13(i + vec3(1.0, 1.0, 1.0));
                float nx00 = mix(n000, n100, f.x);
                float nx10 = mix(n010, n110, f.x);
                float nx01 = mix(n001, n101, f.x);
                float nx11 = mix(n011, n111, f.x);
                return mix(mix(nx00, nx10, f.y), mix(nx01, nx11, f.y), f.z);
              }
            `),
          ],
          statements: ({ inputs, outputs }) =>
            dyno.unindentLines(`
              ${outputs.outCenter} = ${inputs.center};
              ${outputs.outScales} = ${inputs.scales};
              ${outputs.outRgb} = ${inputs.rgb};
              ${outputs.outOpacity} = ${inputs.opacity};

              float ssMode = ${inputs.mode};
              float ssP = clamp(${inputs.progress}, 0.0, 1.0);
              if (ssMode > 0.5 && ssP < 0.999) {
                if (ssMode < 1.5) {
                  // Mode 1: radial-edges — staggered point-to-splat growth preserving original splat colors
                  float ssRand = ssHash13(${inputs.center});
                  float ssDelay = ssRand * 0.42;
                  float ssLocal = clamp((ssP - ssDelay) / 0.52, 0.0, 1.0);
                  float ssEase = ssLocal * ssLocal * (3.0 - 2.0 * ssLocal);
                  ${outputs.outScales} = ${inputs.scales} * mix(0.14, 1.0, ssEase);
                  ${outputs.outOpacity} = ${inputs.opacity} * smoothstep(0.0, 0.25, ssLocal);
                  ${outputs.outRgb} = ${inputs.rgb};
                } else if (ssMode < 2.5) {
                  // Mode 2: splat-fly-in — swirling 3D particle fly-in preserving original splat colors
                  float ssRand = ssHash13(${inputs.center});
                  vec3 ssDir = ssHash33(${inputs.center} + vec3(1.7, 3.1, 2.3));
                  float ssDelay = ssRand * 0.46;
                  float ssLocal = clamp((ssP - ssDelay) / 0.54, 0.0, 1.0);
                  float ssInv = 1.0 - ssLocal;
                  float ssEase = 1.0 - ssInv * ssInv * ssInv;
                  float ssAngle = (1.0 - ssEase) * (ssRand > 0.5 ? 1.5 : -1.5);
                  float ssCa = cos(ssAngle);
                  float ssSa = sin(ssAngle);
                  vec3 ssOffset = normalize(ssDir + vec3(0.001, 0.22, 0.001)) * (1.8 + ssRand * 1.4);
                  vec3 ssSwirl = vec3(
                    ssOffset.x * ssCa - ssOffset.z * ssSa,
                    ssOffset.y + (1.0 - ssEase) * 0.45,
                    ssOffset.x * ssSa + ssOffset.z * ssCa
                  );
                  ${outputs.outCenter} = ${inputs.center} + ssSwirl * (1.0 - ssEase);
                  ${outputs.outScales} = ${inputs.scales} * mix(0.18, 1.0, ssEase);
                  ${outputs.outOpacity} = ${inputs.opacity} * smoothstep(0.0, 0.16, ssLocal);
                  ${outputs.outRgb} = ${inputs.rgb};
                } else if (ssMode < 3.5) {
                  // Mode 3: depth-lidar — crisp blue contour/edge scan lines travel from front to very back; splats reveal shortly behind
                  float ssDist = length(${inputs.center} - ${inputs.camPos});
                  float ssMaxD = max(12.0, ${inputs.maxDist});
                  float ssCurve = mix(ssP, ssP * ssP, 0.35);
                  float ssLineWave = mix(0.25, ssMaxD * 1.18, ssCurve);
                  float ssGap = max(1.2, ssMaxD * 0.085);
                  float ssSplatWave = ssLineWave - ssGap;
                  float ssBandW = max(0.22, ssLineWave * 0.022);

                  float d1 = (ssDist - ssLineWave) / ssBandW;
                  float ssLine1 = exp(-(d1 * d1));
                  float d2 = (ssDist - (ssLineWave - ssBandW * 2.2)) / (ssBandW * 0.6);
                  float ssLine2 = exp(-(d2 * d2)) * 0.45;
                  float ssWaveMask = clamp(ssLine1 + ssLine2, 0.0, 1.0);

                  // Emphasize fine edge/detail & anisotropic contour splats without sqrt
                  float ssLenSq = dot(${inputs.scales}, ${inputs.scales});
                  float ssEdgeDetail = 1.0 - smoothstep(0.0004, 0.0225, ssLenSq);
                  float ssMinS = min(${inputs.scales}.x, min(${inputs.scales}.y, ${inputs.scales}.z));
                  float ssMaxS = max(0.0001, max(${inputs.scales}.x, max(${inputs.scales}.y, ${inputs.scales}.z)));
                  float ssAniso = 1.0 - ssMinS / ssMaxS;
                  float ssContour = clamp(max(ssEdgeDetail, ssAniso * 0.55), 0.08, 1.0);
                  float ssScanLine = ssWaveMask * ssContour;

                  float ssReveal = 1.0 - smoothstep(-ssBandW * 0.9, ssBandW * 0.45, ssDist - ssSplatWave);
                  ssReveal = max(ssReveal, smoothstep(0.88, 1.0, ssP));

                  ${outputs.outOpacity} = ${inputs.opacity} * max(ssReveal, ssScanLine * 0.95);
                  ${outputs.outScales} = ${inputs.scales} * mix(mix(0.22, 1.0, ssReveal), 0.20, ssScanLine * (1.0 - ssReveal * 0.6));
                  vec3 ssBlue = mix(vec3(0.15, 0.72, 1.0), vec3(0.75, 0.96, 1.0), ssLine1 * 0.65);
                  ${outputs.outRgb} = mix(${inputs.rgb}, ssBlue, clamp(ssScanLine * 0.95, 0.0, 1.0));
                } else if (ssMode < 4.5) {
                  // Mode 4: point-cloud-bloom — fine detail/edge splats first as crisp cloud, large surfaces bloom last
                  float ssRand = ssHash13(${inputs.center});
                  float ssLen = length(${inputs.scales});
                  float ssSizeNorm = clamp((ssLen - 0.015) / 0.18, 0.0, 1.0);
                  float ssDelay = ssSizeNorm * 0.42 + ssRand * 0.12;
                  float ssLocal = clamp((ssP - ssDelay) / 0.46, 0.0, 1.0);
                  float ssBloom = smoothstep(0.32, 1.0, ssP);
                  float ssEase = ssLocal * ssLocal * (3.0 - 2.0 * ssLocal);
                  ${outputs.outScales} = ${inputs.scales} * mix(0.14, 1.0, max(ssBloom, ssEase * 0.35));
                  ${outputs.outOpacity} = ${inputs.opacity} * smoothstep(0.0, 0.22, ssLocal);
                  ${outputs.outRgb} = ${inputs.rgb};
                } else if (ssMode < 5.5) {
                  // Mode 5: monochrome-topdown — top-down organic monochrome white point-cloud build with mist & sparkles
                  float ssBuildP = clamp(ssP / 0.74, 0.0, 1.0);
                  float ssSettleP = smoothstep(0.70, 1.0, ssP);
                  float ssHSpan = max(1.0, ${inputs.boundsMaxY} - ${inputs.boundsMinY});
                  float ssYTop = ${inputs.boundsMaxY} + ssHSpan * 0.25;
                  float ssYBot = ${inputs.boundsMinY} - ssHSpan * 0.25;
                  float ssYNorm = clamp((ssYTop - ${inputs.center}.y) / max(0.5, ssYTop - ssYBot), 0.0, 1.0);
                  float ssRand = ssHash13(${inputs.center} * 7.3);
                  float ssNoise = ssNoise3(${inputs.center} * (2.6 / max(2.0, ${inputs.boundsRadius} * 0.35)));
                  float ssFront = mix(-0.18, 1.24, ssBuildP * (0.35 + 0.65 * ssBuildP));
                  float ssDelta = ssFront - (ssYNorm + (ssNoise - 0.5) * 0.24 + (ssRand - 0.5) * 0.16);
                  float ssVis = smoothstep(-0.14, 0.22, ssDelta);
                  float ssFd = (ssDelta - 0.04) / 0.16;
                  float ssFrontBand = exp(-(ssFd * ssFd)) * (1.0 - ssSettleP);

                  float ssLuma = dot(${inputs.rgb}, vec3(0.299, 0.587, 0.114));
                  float ssMonoVal = clamp(0.42 + pow(max(ssLuma, 0.0001), 0.68) * 0.92, 0.28, 1.25);
                  vec3 ssMonoRgb = vec3(ssMonoVal, ssMonoVal * 1.01, ssMonoVal * 1.04);

                  float ssSparkle = step(0.84, ssRand) * smoothstep(0.45, 0.9, ssLuma) * (1.0 - ssSettleP);
                  float ssIsMist = step(0.86, ssHash13(${inputs.center} * 3.1 + vec3(4.2, 1.7, 2.9)));
                  float ssPinScale = mix(0.20, 0.95, ssIsMist * (0.35 + 0.65 * ssFrontBand));
                  float ssMistAlpha = mix(1.0, 0.34, ssIsMist * (1.0 - ssSettleP));
                  vec3 ssMonoGlow = ssMonoRgb + vec3(0.45, 0.52, 0.62) * (ssFrontBand * 0.55 + ssSparkle * 0.45);

                  ${outputs.outScales} = ${inputs.scales} * mix(ssPinScale, 1.0, ssSettleP);
                  ${outputs.outOpacity} = ${inputs.opacity} * max(ssVis, ssSettleP) * ssMistAlpha;
                  ${outputs.outRgb} = mix(ssMonoGlow, ${inputs.rgb}, ssSettleP);
                } else if (ssMode < 6.5) {
                  // Mode 6: cyan-shockwave — 3D spherical cyan-blue volumetric wave morphing monochrome cloud into full RGB
                  float ssCloudIn = smoothstep(0.0, 0.14, ssP);
                  float ssRNorm = max(1.0, ${inputs.boundsRadius});
                  float ssRawDist = length(${inputs.center} - ${inputs.boundsCenter});
                  float ssTurb = (ssNoise3(${inputs.center} * (2.4 / max(1.5, ssRNorm * 0.28))) - 0.5) * ssRNorm * 0.22
                    + (ssHash13(${inputs.center} * 5.7) - 0.5) * ssRNorm * 0.08;
                  float ssDist = ssRawDist + ssTurb;
                  float ssWaveP = clamp((ssP - 0.05) / 0.91, 0.0, 1.0);
                  float ssWaveEase = mix(ssWaveP, ssWaveP * ssWaveP * (3.0 - 2.0 * ssWaveP), 0.55);
                  float ssBandW = max(0.45, ssRNorm * 0.15);
                  float ssWaveR = mix(-ssBandW * 1.4, ssRNorm * 1.45 + ssBandW * 2.4, ssWaveEase);
                  float ssRel = ssDist - ssWaveR;

                  float ssReveal = max(1.0 - smoothstep(-ssBandW * 0.85, ssBandW * 0.75, ssRel), smoothstep(0.94, 1.0, ssP));
                  float ssWaveEnv = (1.0 - smoothstep(0.90, 1.0, ssP)) * smoothstep(0.02, 0.12, ssP);
                  float ssWd = ssRel / (ssBandW * 0.72);
                  float ssWave = exp(-(ssWd * ssWd)) * ssWaveEnv;
                  float ssLd = (ssRel - ssBandW * 0.55) / (ssBandW * 1.05);
                  float ssLeadMist = exp(-(ssLd * ssLd)) * 0.55 * ssWaveEnv;

                  float ssLuma = dot(${inputs.rgb}, vec3(0.299, 0.587, 0.114));
                  float ssMonoVal = clamp(0.42 + pow(max(ssLuma, 0.0001), 0.68) * 0.92, 0.28, 1.25);
                  vec3 ssMonoRgb = vec3(ssMonoVal, ssMonoVal * 1.01, ssMonoVal * 1.04);

                  vec3 ssCyan = mix(vec3(0.24, 0.68, 1.0), vec3(0.68, 0.94, 1.0), ssWave);
                  vec3 ssBaseCol = mix(ssMonoRgb, ${inputs.rgb}, ssReveal);
                  float ssWaveMix = clamp(ssWave * 0.78 + ssLeadMist * 0.45, 0.0, 0.92);
                  ${outputs.outRgb} = mix(ssBaseCol, ssCyan, ssWaveMix) + ssCyan * (ssWave * 0.55 + ssLeadMist * 0.25);
                  float ssBaseScale = mix(0.22, 1.0, ssReveal);
                  ${outputs.outScales} = ${inputs.scales} * (ssBaseScale + ssWave * 1.35 + ssLeadMist * 0.75);
                  ${outputs.outOpacity} = ${inputs.opacity} * max(ssCloudIn, ssReveal) * mix(1.0, 0.68, clamp(ssWave * 0.65 + ssLeadMist * 0.45, 0.0, 1.0));
                } else {
                  // Mode 7: animus-materialize — Stage 1 (0.00-0.46) top-down monochrome build + Stage 2 (0.44-1.00) cyan shockwave to RGB
                  float ssBuildP = clamp(ssP / 0.46, 0.0, 1.0);
                  float ssHSpan = max(1.0, ${inputs.boundsMaxY} - ${inputs.boundsMinY});
                  float ssYTop = ${inputs.boundsMaxY} + ssHSpan * 0.25;
                  float ssYBot = ${inputs.boundsMinY} - ssHSpan * 0.25;
                  float ssYNorm = clamp((ssYTop - ${inputs.center}.y) / max(0.5, ssYTop - ssYBot), 0.0, 1.0);
                  float ssRand = ssHash13(${inputs.center} * 7.3);
                  float ssNoise = ssNoise3(${inputs.center} * (2.6 / max(2.0, ${inputs.boundsRadius} * 0.35)));
                  float ssFront = mix(-0.18, 1.24, ssBuildP * (0.35 + 0.65 * ssBuildP));
                  float ssDelta = ssFront - (ssYNorm + (ssNoise - 0.5) * 0.24 + (ssRand - 0.5) * 0.16);
                  float ssVis = max(smoothstep(-0.14, 0.22, ssDelta), smoothstep(0.42, 0.48, ssP));
                  float ssFd = (ssDelta - 0.04) / 0.16;
                  float ssFrontBand = exp(-(ssFd * ssFd)) * (1.0 - smoothstep(0.40, 0.50, ssP));

                  float ssLuma = dot(${inputs.rgb}, vec3(0.299, 0.587, 0.114));
                  float ssMonoVal = clamp(0.42 + pow(max(ssLuma, 0.0001), 0.68) * 0.92, 0.28, 1.25);
                  vec3 ssMonoRgb = vec3(ssMonoVal, ssMonoVal * 1.01, ssMonoVal * 1.04);
                  float ssSparkle = step(0.84, ssRand) * smoothstep(0.45, 0.9, ssLuma);
                  float ssIsMist = step(0.86, ssHash13(${inputs.center} * 3.1 + vec3(4.2, 1.7, 2.9)));

                  float ssRNorm = max(1.0, ${inputs.boundsRadius});
                  float ssRawDist = length(${inputs.center} - ${inputs.boundsCenter});
                  float ssTurb = (ssNoise3(${inputs.center} * (2.4 / max(1.5, ssRNorm * 0.28))) - 0.5) * ssRNorm * 0.22
                    + (ssHash13(${inputs.center} * 5.7) - 0.5) * ssRNorm * 0.08;
                  float ssDist = ssRawDist + ssTurb;
                  float ssWaveP = clamp((ssP - 0.44) / 0.54, 0.0, 1.0);
                  float ssWaveEase = mix(ssWaveP, ssWaveP * ssWaveP * (3.0 - 2.0 * ssWaveP), 0.55);
                  float ssBandW = max(0.45, ssRNorm * 0.15);
                  float ssWaveR = mix(-ssBandW * 1.4, ssRNorm * 1.45 + ssBandW * 2.4, ssWaveEase);
                  float ssRel = ssDist - ssWaveR;

                  float ssReveal = max(1.0 - smoothstep(-ssBandW * 0.85, ssBandW * 0.75, ssRel), smoothstep(0.95, 1.0, ssP));
                  float ssWaveEnv = (1.0 - smoothstep(0.90, 1.0, ssP)) * smoothstep(0.43, 0.50, ssP);
                  float ssWd = ssRel / (ssBandW * 0.72);
                  float ssWave = exp(-(ssWd * ssWd)) * ssWaveEnv;
                  float ssLd = (ssRel - ssBandW * 0.55) / (ssBandW * 1.05);
                  float ssLeadMist = exp(-(ssLd * ssLd)) * 0.55 * ssWaveEnv;

                  vec3 ssCyan = mix(vec3(0.24, 0.68, 1.0), vec3(0.68, 0.94, 1.0), ssWave);
                  float ssPinScale = mix(0.20, 0.95, ssIsMist * (0.35 + 0.65 * ssFrontBand));
                  float ssBaseScale = mix(ssPinScale, 1.0, ssReveal);
                  ${outputs.outScales} = ${inputs.scales} * (ssBaseScale + ssWave * 1.35 + ssLeadMist * 0.75);

                  vec3 ssMonoStage = ssMonoRgb + vec3(0.45, 0.52, 0.62) * (ssFrontBand * 0.55 + ssSparkle * 0.45) * (1.0 - ssReveal);
                  vec3 ssBaseCol = mix(ssMonoStage, ${inputs.rgb}, ssReveal);
                  float ssWaveMix = clamp(ssWave * 0.78 + ssLeadMist * 0.45, 0.0, 0.92);
                  ${outputs.outRgb} = mix(ssBaseCol, ssCyan, ssWaveMix) + ssCyan * (ssWave * 0.55 + ssLeadMist * 0.25);

                  float ssMistAlpha = mix(1.0, 0.36, ssIsMist * (1.0 - ssReveal));
                  ${outputs.outOpacity} = ${inputs.opacity} * max(ssVis, ssReveal) * ssMistAlpha * mix(1.0, 0.68, clamp(ssWave * 0.65 + ssLeadMist * 0.45, 0.0, 1.0));
                }
              }
            `),
        });

        const { outCenter, outScales, outRgb, outOpacity } = transDyno.outputs;

        return {
          gsplat: dyno.combineGsplat({
            gsplat,
            center: outCenter,
            scales: outScales,
            rgb: outRgb,
            opacity: outOpacity,
          }),
        };
      },
    );
  }

  private markSplatsDirty(notify = true): void {
    this.worldModifierEpoch += 1;
    for (const entry of this.entries.values()) {
      if (entry.group.visible) {
        entry.mesh.updateVersion();
        entry.lastModifierEpoch = this.worldModifierEpoch;
      }
    }
    if (notify) this.onDirtyCb?.();
  }

  public async init(
    canvas: HTMLCanvasElement,
    options?: { splatBudget?: number; maxLoadedSplats?: number; onDirty?: () => void },
  ): Promise<void> {
    this.disposed = false;
    this.splatBudget = options?.splatBudget ?? this.splatBudget;
    this.maxLoadedSplats = options?.maxLoadedSplats ?? 2;
    this.onDirtyCb = options?.onDirty;
    this.width = canvas.clientWidth > 4 ? canvas.clientWidth : (canvas.width || 1280);
    this.height = canvas.clientHeight > 4 ? canvas.clientHeight : (canvas.height || 720);

    const doInit = async () => {
      this.renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: false,
        powerPreference: 'high-performance',
        alpha: true,
        preserveDrawingBuffer: true,
      });
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      this.renderer.setSize(this.width, this.height, false);
      this.renderer.setClearColor(0x070a10, 0);
      this.perfProfile = detectTransitionPerfProfile(this.renderer.getContext());
      this.transitionQualityScale = this.perfProfile.initialScale;
      this.lastAppliedLodCount = this.splatBudget;

      this.spark = new SparkRenderer({
        renderer: this.renderer,
        enableLod: true,
        lodSplatCount: this.splatBudget,
        lodRenderScale: 1.0,
        onDirty: () => {
          if (!this.disposed) this.onDirtyCb?.();
        },
      });
      this.scene.add(this.spark);

      const grid = new THREE.GridHelper(24, 24, 0x475569, 0x1e293b);
      const axes = new THREE.AxesHelper(2.0);
      this.helpersGroup.add(grid, axes);
      this.helpersGroup.visible = false;
      this.scene.add(this.helpersGroup);
      this.scene.add(this.markersGroup);

      this.setColorMatch(DEFAULT_COLOR_MATCH);
    };

    this.initPromise = doInit();
    await this.initPromise;
  }

  public async loadSplat(
    id: string,
    source: string | Uint8Array | Blob,
    options?: SplatLoadOptions,
  ): Promise<void> {
    if (this.initPromise) {
      await this.initPromise;
    }
    if (this.disposed) return;

    const cacheKey = typeof source === 'string' ? `${source}|${options?.format ?? 'auto'}` : null;

    // Fast path: splat with identical source is already resident on this WebGL context
    const currentEntry = this.entries.get(id);
    if (cacheKey && currentEntry?.sourceKey === cacheKey) {
      if (options?.alignmentMatrix4x4) {
        this.setAlignmentMatrix(id, options.alignmentMatrix4x4);
      }
      if (options?.maxSh !== undefined) {
        currentEntry.mesh.maxSh = options.maxSh;
      }
      // Refresh LRU position
      this.entries.delete(id);
      this.entries.set(id, currentEntry);
      this.syncVisibility();
      options?.onProgress?.(1);
      this.onDirtyCb?.();
      return;
    }

    // Enforce Active + Prefetch-1 memory discipline in Player (maxLoadedSplats=2) or higher limit in Studio
    if (!this.entries.has(id) && this.entries.size >= this.maxLoadedSplats) {
      for (const existingId of this.entries.keys()) {
        const isProtected =
          existingId === this.activeSplatId ||
          existingId === id ||
          Boolean(this.visibleSplatIds?.has(existingId));
        if (!isProtected) {
          this.unloadSplat(existingId);
          break;
        }
      }
    }

    if (this.entries.has(id)) {
      this.unloadSplat(id);
    }

    // Check shared decoded CPU cache first (or wait for any in-flight decode of same URL)
    let cachedSnap: CachedPackedSplatData | null = null;
    if (cacheKey) {
      const hit = decodedSplatCache.get(cacheKey);
      if (hit) {
        touchDecodedCache(cacheKey, hit);
        cachedSnap = hit;
      } else {
        const pending = inFlightSplatDecodes.get(cacheKey);
        if (pending) {
          cachedSnap = await pending;
          if (this.disposed) return;
        }
      }
    }

    let url = '';
    let objectUrl: string | undefined;
    let resolveInFlight: (data: CachedPackedSplatData | null) => void = () => {};
    let shouldRegisterInFlight = false;

    if (!cachedSnap) {
      if (typeof source === 'string') {
        url = source;
        if (cacheKey && !inFlightSplatDecodes.has(cacheKey)) {
          shouldRegisterInFlight = true;
          const promise = new Promise<CachedPackedSplatData | null>((res) => {
            resolveInFlight = res;
          });
          inFlightSplatDecodes.set(cacheKey, promise);
        }
      } else if (source instanceof Blob) {
        objectUrl = URL.createObjectURL(source);
        url = objectUrl;
      } else {
        const copy = new Uint8Array(source.byteLength);
        copy.set(source);
        objectUrl = URL.createObjectURL(new Blob([copy.buffer]));
        url = objectUrl;
      }
    }

    const mesh = cachedSnap
      ? new SplatMesh({
          packedSplats: instantiatePackedSplats(cachedSnap),
          splatEncoding: { ...cachedSnap.splatEncoding },
          raycastable: true,
          worldModifiers: [this.worldModifier],
        })
      : new SplatMesh({
          url,
          fileType: mapFormat(options?.format),
          lod: true,
          lodAbove: 300_000,
          raycastable: true,
          worldModifiers: [this.worldModifier],
          onProgress: (ev) => {
            if (options?.onProgress && ev.lengthComputable && ev.total > 0) {
              options.onProgress(Math.min(0.99, ev.loaded / ev.total));
            }
          },
        });
    mesh.maxSh = options?.maxSh ?? this.maxSh;

    const group = new THREE.Group();
    group.visible = this.activeSplatId === null || this.activeSplatId === id;
    group.add(mesh);
    this.scene.add(group);

    const entry: LoadedSplatEntry = {
      id,
      mesh,
      group,
      objectUrl,
      sourceKey: cacheKey ?? undefined,
      lastModifierEpoch: -1,
    };
    this.entries.set(id, entry);
    if (options?.alignmentMatrix4x4) {
      this.setAlignmentMatrix(id, options.alignmentMatrix4x4);
    }

    try {
      await mesh.initialized;
      if (!cachedSnap && shouldRegisterInFlight && cacheKey && mesh.packedSplats) {
        const snap = snapshotPackedSplats(mesh.packedSplats);
        touchDecodedCache(cacheKey, snap);
        resolveInFlight(snap);
      } else if (shouldRegisterInFlight) {
        resolveInFlight(null);
      }
    } catch (err) {
      if (shouldRegisterInFlight) {
        resolveInFlight(null);
      }
      this.scene.remove(group);
      mesh.dispose();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
      this.entries.delete(id);
      throw err;
    } finally {
      if (shouldRegisterInFlight && cacheKey) {
        inFlightSplatDecodes.delete(cacheKey);
      }
    }
    if (this.disposed) return;
    options?.onProgress?.(1);

    if (this.activeSplatId === null) {
      this.activeSplatId = id;
    }
    this.syncVisibility();
    mesh.updateVersion();
    this.onDirtyCb?.();
    window.setTimeout(() => {
      if (!this.disposed) this.onDirtyCb?.();
    }, 80);
  }

  private syncVisibility(): void {
    for (const [id, entry] of this.entries) {
      entry.group.visible = this.visibleSplatIds
        ? this.visibleSplatIds.has(id)
        : id === this.activeSplatId;
      if (entry.group.visible && entry.lastModifierEpoch !== this.worldModifierEpoch) {
        entry.mesh.updateVersion();
        entry.lastModifierEpoch = this.worldModifierEpoch;
      }
    }
  }

  public setVisibleSplats(ids: string[]): void {
    this.visibleSplatIds = new Set(ids);
    this.syncVisibility();
    this.onDirtyCb?.();
  }

  public setShowHelpers(visible: boolean): void {
    this.helpersGroup.visible = visible;
    this.onDirtyCb?.();
  }

  public setMarkers(markers: DebugMarker3D[]): void {
    while (this.markersGroup.children.length > 0) {
      const child = this.markersGroup.children.pop()!;
      this.markersGroup.remove(child);
      const geo = (child as THREE.Mesh).geometry;
      if (geo) geo.dispose();
      const mat = (child as THREE.Mesh).material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    }

    const sphereGeo = new THREE.SphereGeometry(0.08, 14, 14);
    for (let i = 0; i < markers.length; i++) {
      const mk = markers[i];
      const color = new THREE.Color(mk.color);
      const mesh = new THREE.Mesh(
        sphereGeo.clone(),
        new THREE.MeshBasicMaterial({ color, depthTest: false }),
      );
      mesh.renderOrder = 999;
      mesh.position.set(mk.pos[0], mk.pos[1], mk.pos[2]);
      this.markersGroup.add(mesh);

      if (mk.connectToPrev && i > 0) {
        const prev = markers[i - 1];
        const lineGeo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(prev.pos[0], prev.pos[1], prev.pos[2]),
          new THREE.Vector3(mk.pos[0], mk.pos[1], mk.pos[2]),
        ]);
        const line = new THREE.Line(
          lineGeo,
          new THREE.LineBasicMaterial({ color, depthTest: false }),
        );
        line.renderOrder = 998;
        this.markersGroup.add(line);
      }
    }
    sphereGeo.dispose();
    this.onDirtyCb?.();
  }

  public unloadSplat(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.scene.remove(entry.group);
    entry.mesh.dispose();
    if (entry.objectUrl) {
      URL.revokeObjectURL(entry.objectUrl);
    }
    this.entries.delete(id);
    this.cachedSplatBounds.delete(id);
    if (this.activeSplatId === id) {
      this.activeSplatId = null;
    }
    this.onDirtyCb?.();
  }

  public hasLoadedSplat(id: string): boolean {
    return this.entries.has(id);
  }

  public setActiveSplat(id: string | null): void {
    const changed = this.activeSplatId !== id || this.visibleSplatIds !== null;
    this.activeSplatId = id;
    this.visibleSplatIds = null;
    if (id !== null) {
      const entry = this.entries.get(id);
      if (entry) {
        this.entries.delete(id);
        this.entries.set(id, entry);
      }
    }
    this.syncVisibility();
    if (changed) this.onDirtyCb?.();
  }

  public setAlignmentMatrix(id: string, mat4: Mat4Tuple): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (!entry.group.matrixAutoUpdate) {
      const cur = entry.group.matrix.elements;
      let same = true;
      for (let i = 0; i < 16; i++) {
        if (Math.abs(cur[i] - mat4[i]) > 1e-6) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    const m = new THREE.Matrix4().fromArray(mat4);
    entry.group.matrixAutoUpdate = false;
    entry.group.matrix.copy(m);
    entry.group.matrixWorldNeedsUpdate = true;
    entry.group.updateMatrixWorld(true);
    entry.mesh.updateVersion();
    this.cachedSplatBounds.delete(id);
    this.onDirtyCb?.();
  }

  public setCamera(pose: CameraPoseInput, aspect: number): void {
    this.useOrtho = false;
    this.perspectiveCamera.fov = pose.fovVerticalDeg;
    this.perspectiveCamera.aspect = Math.max(0.1, aspect);
    this.perspectiveCamera.near = pose.nearClip ?? 0.05;
    this.perspectiveCamera.far = pose.farClip ?? 500;
    this.perspectiveCamera.position.set(pose.pos[0], pose.pos[1], pose.pos[2]);
    this.perspectiveCamera.quaternion.set(
      pose.rotQuat[0],
      pose.rotQuat[1],
      pose.rotQuat[2],
      pose.rotQuat[3],
    );
    this.perspectiveCamera.updateProjectionMatrix();
    this.perspectiveCamera.updateMatrixWorld();
  }

  public setTopDownOrtho(
    enabled: boolean,
    centerXZ: [number, number],
    halfExtentM: number,
    maxSliceY: number,
  ): void {
    this.useOrtho = enabled;
    this.setHeightSlice(enabled, maxSliceY);
    if (!enabled) return;

    const aspect = Math.max(0.1, this.width / Math.max(1, this.height));
    const halfH = Math.max(1, halfExtentM);
    const halfW = halfH * aspect;
    this.orthoCamera.left = -halfW;
    this.orthoCamera.right = halfW;
    this.orthoCamera.top = halfH;
    this.orthoCamera.bottom = -halfH;
    this.orthoCamera.near = 0.05;
    this.orthoCamera.far = 120;
    this.orthoCamera.position.set(centerXZ[0], maxSliceY + 20, centerXZ[1]);
    this.orthoCamera.up.set(0, 0, -1);
    this.orthoCamera.lookAt(centerXZ[0], 0, centerXZ[1]);
    this.orthoCamera.updateProjectionMatrix();
    this.orthoCamera.updateMatrixWorld();
  }

  public setHeightSlice(enabled: boolean, maxY: number): void {
    const nextEn = enabled ? 1.0 : 0.0;
    if (this.uSliceEnabled.value === nextEn && Math.abs(this.uSliceMaxY.value - maxY) < 1e-4) {
      return;
    }
    this.uSliceEnabled.value = nextEn;
    this.uSliceMaxY.value = maxY;
    this.markSplatsDirty();
  }

  public setColorMatch(cm: ColorMatch): void {
    const nextExp = Math.pow(2, cm.exposureEv);
    const nextGammaInv = 1.0 / Math.max(0.25, cm.gamma ?? 1.0);
    const [r, g, b] = kelvinAndTintToRgbMultiplier(cm.whiteBalanceK, cm.tint ?? 0);
    const changed =
      Math.abs(this.uExposure.value - nextExp) > 1e-4 ||
      Math.abs(this.uContrast.value - cm.contrast) > 1e-4 ||
      Math.abs(this.uSaturation.value - cm.saturation) > 1e-4 ||
      Math.abs(this.uGammaInv.value - nextGammaInv) > 1e-4 ||
      Math.abs(this.uWbTint.value.x - r) > 1e-4 ||
      Math.abs(this.uWbTint.value.y - g) > 1e-4 ||
      Math.abs(this.uWbTint.value.z - b) > 1e-4;
    if (!changed) return;

    this.uExposure.value = nextExp;
    this.uContrast.value = cm.contrast;
    this.uSaturation.value = cm.saturation;
    this.uGammaInv.value = nextGammaInv;
    this.uWbTint.value.set(r, g, b);
    this.markSplatsDirty();
  }

  public setDensityHeatmap(enabled: boolean): void {
    const next = enabled ? 1.0 : 0.0;
    if (this.uHeatmapEnabled.value === next) return;
    this.uHeatmapEnabled.value = next;
    this.markSplatsDirty();
  }

  private syncTransitionLodBudget(force = false): boolean {
    if (!this.spark) return false;
    const target = this.transitionLodActive
      ? Math.min(this.splatBudget, Math.max(200_000, Math.round(this.splatBudget * this.transitionQualityScale)))
      : this.splatBudget;
    if (!force && this.transitionLodActive && Math.abs(target - this.lastAppliedLodCount) < 25_000) {
      return false;
    }
    if (target === this.lastAppliedLodCount) return false;
    this.spark.lodSplatCount = target;
    this.lastAppliedLodCount = target;
    return true;
  }

  public setTransitionEffect(
    effect: SplatTransitionEffect,
    progress: number,
    cameraPos?: Vec3,
  ): void {
    const modeMap: Record<SplatTransitionEffect, number> = {
      dissolve: 0,
      'radial-edges': 1,
      'splat-fly-in': 2,
      'depth-lidar': 3,
      'point-cloud-bloom': 4,
      'monochrome-topdown': 5,
      'cyan-shockwave': 6,
      'animus-materialize': 7,
    };
    const nextMode = modeMap[effect] ?? 0;
    const nextProgress = Math.max(0, Math.min(1, progress));
    if (cameraPos) {
      this.uTransCamPos.value.set(cameraPos[0], cameraPos[1], cameraPos[2]);
    }
    let nextMaxDist = this.uTransMaxDist.value;
    let nextCenterX = this.uTransBoundsCenter.value.x;
    let nextCenterY = this.uTransBoundsCenter.value.y;
    let nextCenterZ = this.uTransBoundsCenter.value.z;
    let nextMinY = this.uTransBoundsMinY.value;
    let nextMaxY = this.uTransBoundsMaxY.value;
    let nextRadius = this.uTransBoundsRadius.value;

    const needsBounds =
      effect === 'depth-lidar'
      || effect === 'monochrome-topdown'
      || effect === 'cyan-shockwave'
      || effect === 'animus-materialize';
    if (needsBounds && this.activeSplatId) {
      let bounds = this.cachedSplatBounds.get(this.activeSplatId) ?? null;
      if (!bounds) {
        bounds = this.getSplatBounds(this.activeSplatId);
        if (bounds) {
          this.cachedSplatBounds.set(this.activeSplatId, bounds);
        }
      }
      if (bounds) {
        nextCenterX = bounds.center[0];
        nextCenterY = bounds.center[1];
        nextCenterZ = bounds.center[2];
        nextMinY = bounds.min[1];
        nextMaxY = bounds.max[1];
        nextRadius = Math.max(1.0, bounds.radius);

        if (effect === 'depth-lidar') {
          const cx = cameraPos ? cameraPos[0] : this.perspectiveCamera.position.x;
          const cy = cameraPos ? cameraPos[1] : this.perspectiveCamera.position.y;
          const cz = cameraPos ? cameraPos[2] : this.perspectiveCamera.position.z;
          let maxCornerDist = 0;
          for (const x of [bounds.min[0], bounds.max[0]]) {
            for (const y of [bounds.min[1], bounds.max[1]]) {
              for (const z of [bounds.min[2], bounds.max[2]]) {
                const d = Math.hypot(x - cx, y - cy, z - cz);
                if (d > maxCornerDist) maxCornerDist = d;
              }
            }
          }
          nextMaxDist = Math.max(18, maxCornerDist + bounds.radius * 0.6);
        }
      } else if (effect !== 'depth-lidar') {
        nextCenterX = 0;
        nextCenterY = 1;
        nextCenterZ = 0;
        nextMinY = -2;
        nextMaxY = 6;
        nextRadius = 12;
      }
    }
    const isAnimatedTrans = nextMode > 0 && nextProgress < 0.999;
    let lodChanged = false;
    if (isAnimatedTrans !== this.transitionLodActive) {
      this.transitionLodActive = isAnimatedTrans;
      if (!isAnimatedTrans) {
        this.slowTransFrames = 0;
        this.fastTransFrames = 0;
      }
      lodChanged = this.syncTransitionLodBudget(true);
    }
    const maxDistChanged = Math.abs(nextMaxDist - this.uTransMaxDist.value) > 0.1;
    const boundsChanged =
      Math.abs(nextCenterX - this.uTransBoundsCenter.value.x) > 0.01
      || Math.abs(nextCenterY - this.uTransBoundsCenter.value.y) > 0.01
      || Math.abs(nextCenterZ - this.uTransBoundsCenter.value.z) > 0.01
      || Math.abs(nextMinY - this.uTransBoundsMinY.value) > 0.01
      || Math.abs(nextMaxY - this.uTransBoundsMaxY.value) > 0.01
      || Math.abs(nextRadius - this.uTransBoundsRadius.value) > 0.05;
    const changed =
      nextMode !== this.lastTransMode
      || Math.abs(nextProgress - this.lastTransProgress) > 0.001
      || maxDistChanged
      || boundsChanged
      || lodChanged;
    if (!changed) return;

    this.lastTransMode = nextMode;
    this.lastTransProgress = nextProgress;
    this.uTransMode.value = nextMode;
    this.uTransProgress.value = nextProgress;
    this.uTransMaxDist.value = nextMaxDist;
    this.uTransBoundsCenter.value.set(nextCenterX, nextCenterY, nextCenterZ);
    this.uTransBoundsMinY.value = nextMinY;
    this.uTransBoundsMaxY.value = nextMaxY;
    this.uTransBoundsRadius.value = nextRadius;
    this.markSplatsDirty(false);
  }

  public setSplatBudget(maxSplats: number): void {
    this.splatBudget = maxSplats;
    this.syncTransitionLodBudget(true);
    this.onDirtyCb?.();
  }

  public setMaxSh(shDegree: 0 | 1 | 2 | 3): void {
    if (this.maxSh === shDegree) return;
    this.maxSh = shDegree;
    for (const entry of this.entries.values()) {
      entry.mesh.maxSh = shDegree;
    }
    this.markSplatsDirty();
  }

  public getSplatCount(id: string): number {
    const entry = this.entries.get(id);
    if (!entry) return 0;
    const ps = entry.mesh.packedSplats;
    const es = entry.mesh.extSplats;
    return (
      ps?.numSplats ||
      ps?.lodSplats?.numSplats ||
      es?.numSplats ||
      es?.lodSplats?.numSplats ||
      entry.mesh.splats?.getNumSplats() ||
      0
    );
  }

  public getSplatBounds(id: string): SplatBounds | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    entry.group.updateMatrixWorld(true);
    const ps = entry.mesh.packedSplats;
    const es = entry.mesh.extSplats;
    const src =
      (ps?.numSplats ? ps : ps?.lodSplats) ??
      (es?.numSplats ? es : es?.lodSplats) ??
      entry.mesh.splats;
    if (!src || typeof src.forEachSplat !== 'function') return null;

    const total = src.getNumSplats?.() ?? (src as { numSplats?: number }).numSplats ?? 0;
    if (total <= 0) return null;

    const stride = Math.max(1, Math.floor(total / 4096));
    const xs: number[] = [];
    const ys: number[] = [];
    const zs: number[] = [];
    const pt = new THREE.Vector3();
    const worldMat = entry.group.matrixWorld;

    src.forEachSplat((index, center) => {
      if (index % stride !== 0) return;
      if (!Number.isFinite(center.x) || !Number.isFinite(center.y) || !Number.isFinite(center.z)) {
        return;
      }
      pt.copy(center).applyMatrix4(worldMat);
      if (Number.isFinite(pt.x) && Number.isFinite(pt.y) && Number.isFinite(pt.z)) {
        xs.push(pt.x);
        ys.push(pt.y);
        zs.push(pt.z);
      }
    });

    if (xs.length === 0) return null;
    xs.sort((a, b) => a - b);
    ys.sort((a, b) => a - b);
    zs.sort((a, b) => a - b);

    const n = xs.length;
    const loIdx = Math.floor(n * 0.05);
    const hiIdx = Math.min(n - 1, Math.floor(n * 0.95));
    const minX = xs[loIdx];
    const maxX = xs[hiIdx];
    const minY = ys[loIdx];
    const maxY = ys[hiIdx];
    const minZ = zs[loIdx];
    const maxZ = zs[hiIdx];

    const center: Vec3 = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
    const radius = Math.max(0.25, 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ));
    return {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      center,
      radius,
    };
  }

  public raycastSplat(id: string, ndcX: number, ndcY: number): Vec3 | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    entry.group.updateMatrixWorld(true);
    const cam = this.useOrtho ? this.orthoCamera : this.perspectiveCamera;
    cam.updateMatrixWorld();
    this.raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), cam);
    const hits = this.raycaster.intersectObject(entry.mesh, false);
    if (hits.length === 0) return null;
    const p = hits[0].point;
    return [p.x, p.y, p.z];
  }

  public raycastScreen(ndcX: number, ndcY: number): Vec3 | null {
    this.scene.updateMatrixWorld(true);
    const cam = this.useOrtho ? this.orthoCamera : this.perspectiveCamera;
    cam.updateMatrixWorld();
    this.raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), cam);
    const meshes: THREE.Object3D[] = [];
    for (const entry of this.entries.values()) {
      if (entry.group.visible) meshes.push(entry.mesh);
    }
    if (meshes.length === 0) return null;
    const hits = this.raycaster.intersectObjects(meshes, false);
    if (hits.length === 0) return null;
    const p = hits[0].point;
    return [p.x, p.y, p.z];
  }

  public raycastGroundFallback(ndcX: number, ndcY: number, groundY = 0): Vec3 | null {
    const splatHit = this.raycastScreen(ndcX, ndcY);
    if (splatHit) return splatHit;
    const cam = this.useOrtho ? this.orthoCamera : this.perspectiveCamera;
    cam.updateMatrixWorld();
    this.raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), cam);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -groundY);
    const out = new THREE.Vector3();
    const hit = this.raycaster.ray.intersectPlane(plane, out);
    if (!hit) return null;
    return [hit.x, hit.y, hit.z];
  }

  public resize(width: number, height: number, dpr?: number): void {
    if (!this.renderer || width <= 0 || height <= 0) return;
    this.width = width;
    this.height = height;
    if (dpr !== undefined) {
      this.renderer.setPixelRatio(dpr);
    }
    this.renderer.setSize(width, height, false);
    this.perspectiveCamera.aspect = width / height;
    this.perspectiveCamera.updateProjectionMatrix();
  }

  public render(): void {
    if (!this.renderer || this.disposed) return;
    const cam = this.useOrtho ? this.orthoCamera : this.perspectiveCamera;
    if (this.transitionLodActive) {
      const t0 = performance.now();
      this.renderer.render(this.scene, cam);
      const dt = performance.now() - t0;
      this.emaTransitionRenderMs =
        this.emaTransitionRenderMs > 0 ? this.emaTransitionRenderMs * 0.8 + dt * 0.2 : dt;
      if (this.emaTransitionRenderMs > this.perfProfile.slowMs) {
        this.slowTransFrames += 1;
        this.fastTransFrames = 0;
        if (this.slowTransFrames >= 3 && this.transitionQualityScale > this.perfProfile.minScale) {
          this.transitionQualityScale = Math.max(
            this.perfProfile.minScale,
            Number((this.transitionQualityScale - 0.06).toFixed(3)),
          );
          this.slowTransFrames = 0;
          this.syncTransitionLodBudget(false);
        }
      } else if (this.emaTransitionRenderMs < this.perfProfile.fastMs && this.transitionQualityScale < 1.0) {
        this.fastTransFrames += 1;
        this.slowTransFrames = 0;
        if (this.fastTransFrames >= 6) {
          this.transitionQualityScale = Math.min(
            1.0,
            Number((this.transitionQualityScale + 0.05).toFixed(3)),
          );
          this.fastTransFrames = 0;
          this.syncTransitionLodBudget(false);
        }
      } else {
        this.slowTransFrames = 0;
        this.fastTransFrames = 0;
      }
      return;
    }
    this.renderer.render(this.scene, cam);
  }

  public getStats(): RendererStats {
    return {
      backendName: this.backendName,
      activeSplatId: this.activeSplatId,
      loadedSplatCount: this.entries.size,
      splatBudget: this.splatBudget,
      width: this.width,
      height: this.height,
    };
  }

  public dispose(): void {
    this.disposed = true;
    this.setMarkers([]);
    for (const id of [...this.entries.keys()]) {
      this.unloadSplat(id);
    }
    this.spark = null;
    this.renderer?.dispose();
    this.renderer = null;
  }
}
