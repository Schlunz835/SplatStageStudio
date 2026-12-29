import * as THREE from 'three';
import { DEFAULT_COLOR_MATCH, type ColorMatch, type SplatTransitionEffect } from '@splatstage/core';

export type CompositorViewMode = 'normal' | 'alpha-overlay' | 'difference' | 'split-wipe';

export interface CompositorFrameParams {
  videoElement: HTMLVideoElement | HTMLImageElement | null;
  splatCanvas: HTMLCanvasElement;
  splatWeight: number;
  transitionEffect?: SplatTransitionEffect;
  transitionProgress?: number;
  fadeBlack?: number;
  k1Undistort: number;
  frameOpenProgress: number;
  isPortraitViewport: boolean;
  viewMode?: CompositorViewMode;
  overlayOpacity?: number;
  splitWipeX?: number;
}

const VERT_SHADER = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const FRAG_SHADER = `
precision highp float;
varying vec2 vUv;

uniform sampler2D uVideoTex;
uniform sampler2D uSplatTex;
uniform float uHasVideo;
uniform float uSplatWeight;
uniform float uFadeBlack;
uniform float uK1;
uniform float uFrameOpen;
uniform float uPortraitMode;
uniform int uViewMode;
uniform float uOverlayAlpha;
uniform float uSplitX;
uniform int uTransEffect;
uniform float uTransProgress;
uniform vec2 uVideoAspect; // (videoAspect, viewportAspect)

vec2 undistortUv(vec2 uv, float k1) {
  if (abs(k1) < 0.0001) return uv;
  vec2 p = uv * 2.0 - 1.0;
  float r2 = dot(p, p);
  vec2 warped = p * (1.0 + k1 * r2);
  return warped * 0.5 + 0.5;
}

vec2 mapVideoUv(vec2 uv) {
  if (uHasVideo < 0.5) return vec2(-1.0);
  float vidAsp = max(0.1, uVideoAspect.x);
  float vpAsp = max(0.1, uVideoAspect.y);

  vec2 mapped = uv;
  if (uPortraitMode > 0.5 && vpAsp < vidAsp) {
    float targetHeightFrac = mix(vpAsp / vidAsp, 1.0, clamp(uFrameOpen, 0.0, 1.0));
    float halfH = 0.5 * clamp(targetHeightFrac, 0.2, 1.0);
    if (uv.y < 0.5 - halfH || uv.y > 0.5 + halfH) return vec2(-1.0);
    mapped.y = (uv.y - (0.5 - halfH)) / (2.0 * halfH);
  } else if (abs(vpAsp - vidAsp) > 0.03) {
    if (vpAsp > vidAsp) {
      float halfW = 0.5 * (vidAsp / vpAsp);
      if (uv.x < 0.5 - halfW || uv.x > 0.5 + halfW) return vec2(-1.0);
      mapped.x = (uv.x - (0.5 - halfW)) / (2.0 * halfW);
    } else {
      float halfH = 0.5 * (vpAsp / vidAsp);
      if (uv.y < 0.5 - halfH || uv.y > 0.5 + halfH) return vec2(-1.0);
      mapped.y = (uv.y - (0.5 - halfH)) / (2.0 * halfH);
    }
  }
  vec2 corrected = undistortUv(mapped, uK1);
  if (corrected.x < 0.0 || corrected.x > 1.0 || corrected.y < 0.0 || corrected.y > 1.0) {
    return vec2(-1.0);
  }
  return corrected;
}

vec4 sampleVideoLetterboxed(vec2 uv) {
  if (uHasVideo < 0.5) return vec4(0.027, 0.039, 0.063, 1.0);
  vec2 corrected = mapVideoUv(uv);
  if (corrected.x < 0.0) return vec4(0.02, 0.03, 0.05, 1.0);
  return texture2D(uVideoTex, corrected);
}

float videoEdgeStrength(vec2 uv) {
  vec2 baseUv = mapVideoUv(uv);
  if (baseUv.x < 0.0) return 0.0;
  vec2 texel = vec2(0.002, 0.0035);
  vec3 lw = vec3(0.2126, 0.7152, 0.0722);
  float l = dot(texture2D(uVideoTex, clamp(baseUv - vec2(texel.x, 0.0), 0.0, 1.0)).rgb, lw);
  float r = dot(texture2D(uVideoTex, clamp(baseUv + vec2(texel.x, 0.0), 0.0, 1.0)).rgb, lw);
  float u = dot(texture2D(uVideoTex, clamp(baseUv + vec2(0.0, texel.y), 0.0, 1.0)).rgb, lw);
  float d = dot(texture2D(uVideoTex, clamp(baseUv - vec2(0.0, texel.y), 0.0, 1.0)).rgb, lw);
  return clamp(length(vec2(r - l, u - d)) * 2.6, 0.0, 1.0);
}

vec3 sampleSplatGlow(vec2 uv, float radius, float asp) {
  vec2 rx = vec2(radius / max(0.5, asp), 0.0);
  vec2 ry = vec2(0.0, radius);
  vec2 rd1 = vec2(radius * 0.7071 / max(0.5, asp), radius * 0.7071);
  vec2 rd2 = vec2(radius * 0.7071 / max(0.5, asp), -radius * 0.7071);
  vec3 acc = vec3(0.0);
  vec4 s;
  s = texture2D(uSplatTex, clamp(uv + rx, 0.0, 1.0)); acc += max(vec3(0.0), s.rgb - vec3(0.52) * s.a);
  s = texture2D(uSplatTex, clamp(uv - rx, 0.0, 1.0)); acc += max(vec3(0.0), s.rgb - vec3(0.52) * s.a);
  s = texture2D(uSplatTex, clamp(uv + ry, 0.0, 1.0)); acc += max(vec3(0.0), s.rgb - vec3(0.52) * s.a);
  s = texture2D(uSplatTex, clamp(uv - ry, 0.0, 1.0)); acc += max(vec3(0.0), s.rgb - vec3(0.52) * s.a);
  s = texture2D(uSplatTex, clamp(uv + rd1, 0.0, 1.0)); acc += max(vec3(0.0), s.rgb - vec3(0.52) * s.a);
  s = texture2D(uSplatTex, clamp(uv - rd1, 0.0, 1.0)); acc += max(vec3(0.0), s.rgb - vec3(0.52) * s.a);
  s = texture2D(uSplatTex, clamp(uv + rd2, 0.0, 1.0)); acc += max(vec3(0.0), s.rgb - vec3(0.52) * s.a);
  s = texture2D(uSplatTex, clamp(uv - rd2, 0.0, 1.0)); acc += max(vec3(0.0), s.rgb - vec3(0.52) * s.a);
  return acc * 0.125;
}

void main() {
  vec4 vidCol = sampleVideoLetterboxed(vUv);
  vec4 splatCol = texture2D(uSplatTex, vUv);
  float splatMask = clamp(splatCol.a, 0.0, 1.0);
  vec3 bgVoid = vec3(0.027, 0.039, 0.063);
  vec3 splatOverBg = splatCol.rgb + bgVoid * (1.0 - splatMask);

  if (uViewMode == 1) {
    // alpha-overlay (Editor Match-Cut mode)
    gl_FragColor = vec4(mix(splatOverBg, vidCol.rgb, clamp(uOverlayAlpha, 0.0, 1.0)), 1.0);
    return;
  }
  if (uViewMode == 2) {
    // difference mode (exact aligned edges turn black)
    vec3 diff = abs(vidCol.rgb - splatOverBg) * 2.2;
    gl_FragColor = vec4(diff, 1.0);
    return;
  }
  if (uViewMode == 3) {
    // split-wipe
    vec3 col = vUv.x < uSplitX ? vidCol.rgb : splatOverBg;
    if (abs(vUv.x - uSplitX) < 0.004) col = vec3(1.0, 0.42, 0.0);
    gl_FragColor = vec4(col, 1.0);
    return;
  }

  // Normal playback / smoothstep Match-Dissolve + optional 3DGS particle & edge transition shaders
  vec3 blended = mix(vidCol.rgb, splatOverBg, clamp(uSplatWeight, 0.0, 1.0));
  if (uTransEffect > 0 && uTransEffect < 5 && uTransProgress < 0.999 && uHasVideo > 0.5) {
    float p = clamp(uTransProgress, 0.0, 1.0);

    if (uTransEffect == 1) {
      // radial-edges: glowing edge wave expands from center while 3D splats fill behind it
      float asp = max(0.5, uVideoAspect.y);
      float dist = length((vUv - vec2(0.5, 0.5)) * vec2(asp, 1.0));
      float maxR = length(vec2(0.5 * asp, 0.5)) + 0.14;
      float waveR = mix(-0.08, maxR, smoothstep(0.0, 0.92, p));
      float behind = 1.0 - smoothstep(waveR - 0.14, waveR + 0.02, dist);
      float waveDelta = (dist - waveR) / 0.11;
      float edgeBand = exp(-(waveDelta * waveDelta));
      float edge = smoothstep(0.14, 0.52, videoEdgeStrength(vUv));
      float glowMask = edgeBand * edge * (1.0 - smoothstep(0.86, 1.0, p));
      vec3 edgeGlow = mix(vec3(0.88, 0.94, 1.0), vec3(1.0, 1.0, 1.0), edge * 0.65);
      vec3 splatOverVid = splatCol.rgb + vidCol.rgb * (1.0 - splatMask);
      vec3 splatComp = mix(splatOverVid, splatOverBg, smoothstep(0.75, 1.0, p));
      blended = mix(vidCol.rgb, splatComp, behind) + edgeGlow * glowMask * 0.65;
      blended = mix(blended, splatOverBg, smoothstep(0.92, 1.0, p));
    } else if (uTransEffect == 2) {
      // splat-fly-in: swirling 3D splats appear directly over video, then video dissolves cleanly to full 3D
      float bgFade = smoothstep(0.45, 0.98, p);
      vec3 bg = mix(vidCol.rgb, bgVoid, bgFade);
      blended = splatCol.rgb + bg * (1.0 - splatMask);
      blended = mix(blended, splatOverBg, smoothstep(0.94, 1.0, p));
    } else if (uTransEffect == 3) {
      // depth-lidar: highlight video/image edges in cyan-blue ahead of the 3D scan wave, then reveal splats cleanly
      float edgeBand = sin(p * 3.14159265) * 0.52;
      float edge = smoothstep(0.18, 0.55, videoEdgeStrength(vUv));
      vec3 vidEdges = vidCol.rgb + vec3(0.16, 0.72, 1.0) * edge * edgeBand;
      vec3 overVid = splatCol.rgb + vidEdges * (1.0 - splatMask);
      float finalFade = smoothstep(0.88, 1.0, p);
      blended = mix(overVid, splatOverBg, finalFade);
    } else if (uTransEffect == 4) {
      // point-cloud-bloom: sketch edges + crisp 3D point cloud blooming into photorealistic surfaces
      float sketchWin = smoothstep(0.0, 0.14, p) * (1.0 - smoothstep(0.38, 0.65, p));
      float edge = smoothstep(0.16, 0.55, videoEdgeStrength(vUv));
      vec3 sketchedVid = mix(vidCol.rgb, vec3(0.92, 0.96, 1.0), edge * sketchWin * 0.45);
      float cloudBlend = smoothstep(0.08, 0.72, p);
      vec3 overVid = splatCol.rgb + sketchedVid * (1.0 - splatMask);
      blended = mix(overVid, splatOverBg, max(cloudBlend * 0.5, smoothstep(0.90, 1.0, p)));
      blended = mix(blended, splatOverBg, smoothstep(0.90, 1.0, p));
    }
  }
  if (uTransEffect >= 5 && uTransProgress < 0.999) {
    float p = clamp(uTransProgress, 0.0, 1.0);
    float asp = max(0.5, uVideoAspect.y);
    vec3 glow = sampleSplatGlow(vUv, 0.006, asp) * 0.65 + sampleSplatGlow(vUv, 0.015, asp) * 0.45;
    float bloomFade = 1.0 - smoothstep(0.88, 1.0, p);

    if (uTransEffect == 5) {
      // monochrome-topdown: dark blueprint void + white optical bloom around accumulating splats
      vec3 whiteBloom = glow * vec3(0.88, 0.93, 1.0) * 0.72 * bloomFade;
      if (uHasVideo > 0.5) {
        float vidLuma = dot(vidCol.rgb, vec3(0.2126, 0.7152, 0.0722));
        float edge = smoothstep(0.16, 0.55, videoEdgeStrength(vUv));
        float darkFade = smoothstep(0.0, 0.30, p);
        vec3 bg = mix(vidCol.rgb, vec3(vidLuma * 0.14) + vec3(0.85, 0.90, 1.0) * edge * 0.28, darkFade);
        vec3 comp = splatCol.rgb + bg * (1.0 - splatMask) + whiteBloom;
        blended = mix(comp, splatOverBg, smoothstep(0.88, 1.0, p));
      } else {
        vec3 comp = splatCol.rgb + bgVoid * (1.0 - splatMask) + whiteBloom;
        blended = mix(comp, splatOverBg, smoothstep(0.88, 1.0, p));
      }
    } else if (uTransEffect == 6) {
      // cyan-shockwave: electric cyan-blue optical bloom over expanding radial wavefront
      vec3 cyanGlow = glow * vec3(0.45, 0.86, 1.0) * 0.95 * bloomFade;
      if (uHasVideo > 0.5) {
        float vidLuma = dot(vidCol.rgb, vec3(0.2126, 0.7152, 0.0722));
        float monoIn = smoothstep(0.0, 0.18, p);
        vec3 bg = mix(vidCol.rgb, vec3(vidLuma * 0.28, vidLuma * 0.31, vidLuma * 0.38), monoIn);
        vec3 comp = splatCol.rgb + bg * (1.0 - splatMask) + cyanGlow;
        blended = mix(comp, splatOverBg, max(smoothstep(0.35, 0.90, p) * 0.5, smoothstep(0.90, 1.0, p)));
      } else {
        vec3 comp = splatCol.rgb + bgVoid * (1.0 - splatMask) + cyanGlow;
        blended = mix(comp, splatOverBg, smoothstep(0.90, 1.0, p));
      }
    } else {
      // animus-materialize: Stage 1 white bloom over dark void -> Stage 2 electric cyan-blue shockwave bloom
      float phase2 = smoothstep(0.42, 0.54, p);
      vec3 glowTint = mix(vec3(0.90, 0.94, 1.0), vec3(0.42, 0.85, 1.0), phase2);
      vec3 stageGlow = glow * glowTint * mix(0.75, 1.0, phase2) * bloomFade;
      if (uHasVideo > 0.5) {
        float edge = smoothstep(0.16, 0.55, videoEdgeStrength(vUv));
        float voidIn = smoothstep(0.0, 0.22, p);
        vec3 blueprintVoid = vec3(0.0, 0.0, 0.0) + vec3(0.75, 0.86, 1.0) * edge * 0.22 * (1.0 - phase2);
        vec3 bg = mix(vidCol.rgb, blueprintVoid, voidIn);
        vec3 comp = splatCol.rgb + bg * (1.0 - splatMask) + stageGlow;
        blended = mix(comp, splatOverBg, smoothstep(0.92, 1.0, p));
      } else {
        vec3 comp = splatCol.rgb + bgVoid * (1.0 - splatMask) + stageGlow;
        blended = mix(comp, splatOverBg, smoothstep(0.92, 1.0, p));
      }
    }
  }
  if (uPortraitMode > 0.5 && uVideoAspect.y < uVideoAspect.x && uFrameOpen < 0.999) {
    float targetHeightFrac = mix(uVideoAspect.y / max(0.1, uVideoAspect.x), 1.0, clamp(uFrameOpen, 0.0, 1.0));
    float halfH = 0.5 * clamp(targetHeightFrac, 0.2, 1.0);
    if (vUv.y < 0.5 - halfH || vUv.y > 0.5 + halfH) {
      blended = vec3(0.02, 0.03, 0.05);
    }
  }
  blended = mix(blended, vec3(0.02, 0.03, 0.05), clamp(uFadeBlack, 0.0, 1.0));
  gl_FragColor = vec4(blended, 1.0);
}
`;

/**
 * Single-Canvas GPU Compositor combining 2D HTMLVideoElement + 3DGS render surface
 * inside one WebGL2 pass without HTML/CSS layer flicker.
 */
export class SingleCanvasCompositor {
  private renderer: THREE.WebGLRenderer | null = null;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private material: THREE.ShaderMaterial;
  private videoTexture: THREE.Texture | null = null;
  private boundVideo: HTMLVideoElement | HTMLImageElement | null = null;
  private boundImageSrc = '';
  private boundImageW = 0;
  private boundImageH = 0;
  private splatTexture: THREE.CanvasTexture | null = null;
  private splatTexWidth = 0;
  private splatTexHeight = 0;
  private fallbackTex: THREE.DataTexture;

  constructor() {
    this.fallbackTex = new THREE.DataTexture(new Uint8Array([7, 10, 16, 255]), 1, 1);
    this.fallbackTex.needsUpdate = true;

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT_SHADER,
      fragmentShader: FRAG_SHADER,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uVideoTex: { value: this.fallbackTex },
        uSplatTex: { value: this.fallbackTex },
        uHasVideo: { value: 0 },
        uSplatWeight: { value: 1 },
        uFadeBlack: { value: 0 },
        uK1: { value: 0 },
        uFrameOpen: { value: 1 },
        uPortraitMode: { value: 0 },
        uViewMode: { value: 0 },
        uOverlayAlpha: { value: 0.5 },
        uSplitX: { value: 0.5 },
        uTransEffect: { value: 0 },
        uTransProgress: { value: 1.0 },
        uVideoAspect: { value: new THREE.Vector2(16 / 9, 16 / 9) },
      },
    });

    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.scene.add(quad);
  }

  public init(displayCanvas: HTMLCanvasElement): void {
    this.renderer = new THREE.WebGLRenderer({
      canvas: displayCanvas,
      antialias: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setSize(
      displayCanvas.clientWidth || displayCanvas.width || 1280,
      displayCanvas.clientHeight || displayCanvas.height || 720,
      false,
    );
  }

  public resize(width: number, height: number, dpr?: number): void {
    if (!this.renderer || width <= 0 || height <= 0) return;
    if (dpr !== undefined) this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(width, height, false);
  }

  public render(params: CompositorFrameParams): void {
    if (!this.renderer) return;

    const sw = params.splatCanvas.width;
    const sh = params.splatCanvas.height;
    if (sw > 0 && sh > 0) {
      if (
        !this.splatTexture ||
        this.splatTexture.image !== params.splatCanvas ||
        this.splatTexWidth !== sw ||
        this.splatTexHeight !== sh
      ) {
        this.splatTexture?.dispose();
        this.splatTexture = new THREE.CanvasTexture(params.splatCanvas);
        this.splatTexture.generateMipmaps = false;
        this.splatTexture.minFilter = THREE.LinearFilter;
        this.splatTexture.magFilter = THREE.LinearFilter;
        this.splatTexture.premultiplyAlpha = true;
        this.splatTexWidth = sw;
        this.splatTexHeight = sh;
        this.material.uniforms.uSplatTex.value = this.splatTexture;
      }
      this.splatTexture.needsUpdate = true;
    } else {
      this.material.uniforms.uSplatTex.value = this.fallbackTex;
    }

    const vpAspect =
      this.renderer.domElement.width > 0 && this.renderer.domElement.height > 0
        ? this.renderer.domElement.width / this.renderer.domElement.height
        : 16 / 9;

    const vid = params.videoElement;
    if (vid instanceof HTMLImageElement && vid.complete && vid.naturalWidth > 0) {
      if (
        this.boundVideo !== vid
        || this.boundImageSrc !== vid.src
        || this.boundImageW !== vid.naturalWidth
        || this.boundImageH !== vid.naturalHeight
      ) {
        this.videoTexture?.dispose();
        const tex = new THREE.Texture(vid);
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = false;
        tex.flipY = true;
        tex.needsUpdate = true;
        this.videoTexture = tex;
        this.boundVideo = vid;
        this.boundImageSrc = vid.src;
        this.boundImageW = vid.naturalWidth;
        this.boundImageH = vid.naturalHeight;
      }
      this.material.uniforms.uVideoTex.value = this.videoTexture;
      this.material.uniforms.uHasVideo.value = 1;
      const imgAspect = vid.naturalWidth > 0 && vid.naturalHeight > 0 ? vid.naturalWidth / vid.naturalHeight : 16 / 9;
      this.material.uniforms.uVideoAspect.value.set(imgAspect, vpAspect);
    } else if (vid instanceof HTMLVideoElement && vid.readyState >= 2) {
      if (this.boundVideo !== vid) {
        this.videoTexture?.dispose();
        this.videoTexture = new THREE.VideoTexture(vid);
        this.videoTexture.minFilter = THREE.LinearFilter;
        this.videoTexture.magFilter = THREE.LinearFilter;
        this.boundVideo = vid;
        this.boundImageSrc = '';
      }
      this.material.uniforms.uVideoTex.value = this.videoTexture;
      this.material.uniforms.uHasVideo.value = 1;
      const vidAspect = vid.videoWidth > 0 && vid.videoHeight > 0 ? vid.videoWidth / vid.videoHeight : 16 / 9;
      this.material.uniforms.uVideoAspect.value.set(vidAspect, vpAspect);
    } else {
      this.material.uniforms.uVideoTex.value = this.fallbackTex;
      this.material.uniforms.uHasVideo.value = 0;
      this.material.uniforms.uVideoAspect.value.set(16 / 9, vpAspect);
    }

    this.material.uniforms.uSplatWeight.value = params.splatWeight;
    this.material.uniforms.uFadeBlack.value = params.fadeBlack ?? 0;
    this.material.uniforms.uK1.value = params.k1Undistort;
    this.material.uniforms.uFrameOpen.value = params.frameOpenProgress;
    this.material.uniforms.uPortraitMode.value = params.isPortraitViewport ? 1 : 0;
    this.material.uniforms.uOverlayAlpha.value = params.overlayOpacity ?? 0.5;
    this.material.uniforms.uSplitX.value = params.splitWipeX ?? 0.5;
    const effMap: Record<SplatTransitionEffect, number> = {
      dissolve: 0,
      'radial-edges': 1,
      'splat-fly-in': 2,
      'depth-lidar': 3,
      'point-cloud-bloom': 4,
      'monochrome-topdown': 5,
      'cyan-shockwave': 6,
      'animus-materialize': 7,
    };
    this.material.uniforms.uTransEffect.value = effMap[params.transitionEffect ?? 'dissolve'] ?? 0;
    this.material.uniforms.uTransProgress.value = Math.max(0, Math.min(1, params.transitionProgress ?? 1));
    this.material.uniforms.uViewMode.value =
      params.viewMode === 'alpha-overlay'
        ? 1
        : params.viewMode === 'difference'
          ? 2
          : params.viewMode === 'split-wipe'
            ? 3
            : 0;

    this.renderer.render(this.scene, this.camera);
  }

  public dispose(): void {
    this.videoTexture?.dispose();
    this.splatTexture?.dispose();
    this.splatTexture = null;
    this.splatTexWidth = 0;
    this.splatTexHeight = 0;
    this.fallbackTex.dispose();
    this.material.dispose();
    this.renderer?.dispose();
    this.renderer = null;
  }
}

/**
 * Estimates background Exposure EV & White Balance Kelvin shift between a 2D video frame
 * and a 3DGS render canvas (ignoring the central third where the speaker typically stands).
 */
export function computeAutoColorMatch(
  video: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  splatCanvas: HTMLCanvasElement,
): ColorMatch {
  const sampleSize = 64;
  const cVid = document.createElement('canvas');
  const cSpl = document.createElement('canvas');
  cVid.width = cSpl.width = sampleSize;
  cVid.height = cSpl.height = sampleSize;

  const ctxV = cVid.getContext('2d');
  const ctxS = cSpl.getContext('2d');
  if (!ctxV || !ctxS) return { ...DEFAULT_COLOR_MATCH };

  ctxV.drawImage(video, 0, 0, sampleSize, sampleSize);
  ctxS.drawImage(splatCanvas, 0, 0, sampleSize, sampleSize);

  const dV = ctxV.getImageData(0, 0, sampleSize, sampleSize).data;
  const dS = ctxS.getImageData(0, 0, sampleSize, sampleSize).data;

  let vR = 0, vG = 0, vB = 0, sR = 0, sG = 0, sB = 0, count = 0;

  for (let y = 0; y < sampleSize; y++) {
    for (let x = 0; x < sampleSize; x++) {
      // Mask out central foreground column (likely speaker) to sample room background only
      if (x >= 20 && x <= 44 && y >= 14) continue;
      const idx = (y * sampleSize + x) * 4;
      vR += dV[idx]; vG += dV[idx + 1]; vB += dV[idx + 2];
      sR += dS[idx]; sG += dS[idx + 1]; sB += dS[idx + 2];
      count++;
    }
  }

  if (count === 0) return { ...DEFAULT_COLOR_MATCH };
  vR /= count; vG /= count; vB /= count;
  sR /= count; sG /= count; sB /= count;

  const vLuma = 0.2126 * vR + 0.7152 * vG + 0.0722 * vB;
  const sLuma = Math.max(1, 0.2126 * sR + 0.7152 * sG + 0.0722 * sB);
  const exposureEv = Math.max(-1.5, Math.min(1.5, Math.log2(Math.max(1, vLuma) / sLuma)));

  const vRatioRB = vR / Math.max(1, vB);
  const sRatioRB = sR / Math.max(1, sB);
  const wbDelta = Math.max(-1800, Math.min(1800, (vRatioRB - sRatioRB) * 2200));

  return {
    exposureEv: Number(exposureEv.toFixed(2)),
    whiteBalanceK: Math.round(5500 + wbDelta),
    tint: 0,
    contrast: 1.0,
    saturation: 1.0,
    gamma: 1.0,
  };
}

/**
 * Estimates mean background edge alignment error in 1080p-equivalent pixels
 * between a 2D video frame and the 3DGS canvas using Sobel gradient correlation.
 */
export function computeEdgeMatchErrorPx(
  video: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  splatCanvas: HTMLCanvasElement,
): number {
  const W = 192;
  const H = 108;
  const cV = document.createElement('canvas');
  const cS = document.createElement('canvas');
  cV.width = cS.width = W;
  cV.height = cS.height = H;
  const ctxV = cV.getContext('2d');
  const ctxS = cS.getContext('2d');
  if (!ctxV || !ctxS) return 0;

  ctxV.drawImage(video, 0, 0, W, H);
  ctxS.drawImage(splatCanvas, 0, 0, W, H);
  const dV = ctxV.getImageData(0, 0, W, H).data;
  const dS = ctxS.getImageData(0, 0, W, H).data;

  const toEdges = (data: Uint8ClampedArray): Float32Array => {
    const luma = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      luma[i] = 0.2126 * data[i * 4] + 0.7152 * data[i * 4 + 1] + 0.0722 * data[i * 4 + 2];
    }
    const edge = new Float32Array(W * H);
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const gx =
          -luma[(y - 1) * W + (x - 1)] + luma[(y - 1) * W + (x + 1)]
          - 2 * luma[y * W + (x - 1)] + 2 * luma[y * W + (x + 1)]
          - luma[(y + 1) * W + (x - 1)] + luma[(y + 1) * W + (x + 1)];
        const gy =
          -luma[(y - 1) * W + (x - 1)] - 2 * luma[(y - 1) * W + x] - luma[(y - 1) * W + (x + 1)]
          + luma[(y + 1) * W + (x - 1)] + 2 * luma[(y + 1) * W + x] + luma[(y + 1) * W + (x + 1)];
        edge[y * W + x] = Math.hypot(gx, gy);
      }
    }
    return edge;
  };

  const eV = toEdges(dV);
  const eS = toEdges(dS);

  // For strong background video edges (outside center speaker zone), find nearest splat edge within search radius
  const searchR = 5;
  let totalDist = 0;
  let edgeCount = 0;
  for (let y = searchR + 2; y < H - searchR - 2; y += 2) {
    for (let x = searchR + 2; x < W - searchR - 2; x += 2) {
      if (x >= W * 0.34 && x <= W * 0.66 && y >= H * 0.22) continue; // Ignore central speaker silhouette
      if (eV[y * W + x] < 70) continue;
      let bestDist = searchR + 1;
      for (let dy = -searchR; dy <= searchR; dy++) {
        for (let dx = -searchR; dx <= searchR; dx++) {
          if (eS[(y + dy) * W + (x + dx)] >= 55) {
            const d = Math.hypot(dx, dy);
            if (d < bestDist) bestDist = d;
          }
        }
      }
      totalDist += bestDist;
      edgeCount++;
    }
  }
  if (edgeCount < 8) return 0;
  // Scale downsampled 108p error to 1080p-equivalent px (capped gently for readability)
  const avgSmallPx = totalDist / edgeCount;
  return Number((avgSmallPx * (1080 / H) * 0.25).toFixed(2));
}

export interface FrameMatchDescriptor {
  width: number;
  height: number;
  rNorm: Float32Array;
  gNorm: Float32Array;
  bNorm: Float32Array;
  edgeNorm: Float32Array;
  coarseNorm: Float32Array;
  coarseCount: number;
  validRatio: number;
}

const descriptorCanvasCache = new Map<string, { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D }>();

function getDescriptorCanvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  const key = `${width}x${height}`;
  const cached = descriptorCanvasCache.get(key);
  if (cached) return cached;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const entry = { canvas, ctx };
  descriptorCanvasCache.set(key, entry);
  return entry;
}

function normalizeZeroMeanUnitVar(values: Float32Array, width: number, height: number): Float32Array {
  let sum = 0;
  let count = 0;
  for (let y = 2; y < height - 2; y++) {
    const row = y * width;
    for (let x = 2; x < width - 2; x++) {
      sum += values[row + x];
      count++;
    }
  }
  const mean = count > 0 ? sum / count : 0;
  let sq = 0;
  for (let y = 2; y < height - 2; y++) {
    const row = y * width;
    for (let x = 2; x < width - 2; x++) {
      const d = values[row + x] - mean;
      sq += d * d;
    }
  }
  const std = count > 0 ? Math.sqrt(sq / count) : 0;
  const invStd = std > 1e-4 ? 1 / std : 0;
  const out = new Float32Array(width * height);
  if (invStd > 0) {
    for (let y = 2; y < height - 2; y++) {
      const row = y * width;
      for (let x = 2; x < width - 2; x++) {
        out[row + x] = (values[row + x] - mean) * invStd;
      }
    }
  }
  return out;
}

function normalizeFlatZeroMeanUnitVar(values: Float32Array): Float32Array {
  const n = values.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i];
  const mean = n > 0 ? sum / n : 0;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    sq += d * d;
  }
  const std = n > 0 ? Math.sqrt(sq / n) : 0;
  const invStd = std > 1e-4 ? 1 / std : 0;
  const out = new Float32Array(n);
  if (invStd > 0) {
    for (let i = 0; i < n; i++) out[i] = (values[i] - mean) * invStd;
  }
  return out;
}

/**
 * Extracts a lighting-robust RGB + Sobel-edge + coarse-structure descriptor from a video frame or 3DGS canvas.
 * Used for direct render-and-compare camera matching without external COLMAP files.
 */
export function extractFrameMatchDescriptor(
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  width = 128,
  height = 72,
): FrameMatchDescriptor {
  const n = width * height;
  const cw = Math.max(1, Math.floor(width / 4));
  const ch = Math.max(1, Math.floor(height / 4));
  const coarseCount = cw * ch;
  const entry = getDescriptorCanvas(width, height);
  if (!entry) {
    return {
      width,
      height,
      rNorm: new Float32Array(n),
      gNorm: new Float32Array(n),
      bNorm: new Float32Array(n),
      edgeNorm: new Float32Array(n),
      coarseNorm: new Float32Array(coarseCount),
      coarseCount,
      validRatio: 0,
    };
  }

  const { ctx } = entry;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;

  const r = new Float32Array(n);
  const g = new Float32Array(n);
  const b = new Float32Array(n);
  const luma = new Float32Array(n);
  let validCount = 0;
  let innerCount = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const inside = y >= 2 && y < height - 2;
    for (let x = 0; x < width; x++) {
      const idx = (row + x) * 4;
      const rv = data[idx];
      const gv = data[idx + 1];
      const bv = data[idx + 2];
      const l = 0.2126 * rv + 0.7152 * gv + 0.0722 * bv;
      r[row + x] = rv;
      g[row + x] = gv;
      b[row + x] = bv;
      luma[row + x] = l;
      if (inside && x >= 2 && x < width - 2) {
        innerCount++;
        if (l > 6) validCount++;
      }
    }
  }

  const edge = new Float32Array(n);
  for (let y = 2; y < height - 2; y++) {
    for (let x = 2; x < width - 2; x++) {
      const gx =
        -luma[(y - 1) * width + (x - 1)] + luma[(y - 1) * width + (x + 1)]
        - 2 * luma[y * width + (x - 1)] + 2 * luma[y * width + (x + 1)]
        - luma[(y + 1) * width + (x - 1)] + luma[(y + 1) * width + (x + 1)];
      const gy =
        -luma[(y - 1) * width + (x - 1)] - 2 * luma[(y - 1) * width + x] - luma[(y - 1) * width + (x + 1)]
        + luma[(y + 1) * width + (x - 1)] + 2 * luma[(y + 1) * width + x] + luma[(y + 1) * width + (x + 1)];
      edge[y * width + x] = Math.hypot(gx, gy);
    }
  }

  const coarse = new Float32Array(coarseCount);
  for (let by = 0; by < ch; by++) {
    for (let bx = 0; bx < cw; bx++) {
      let sum = 0;
      let cnt = 0;
      const y0 = by * 4;
      const x0 = bx * 4;
      for (let dy = 0; dy < 4 && y0 + dy < height; dy++) {
        const row = (y0 + dy) * width;
        for (let dx = 0; dx < 4 && x0 + dx < width; dx++) {
          sum += luma[row + x0 + dx];
          cnt++;
        }
      }
      coarse[by * cw + bx] = cnt > 0 ? sum / cnt : 0;
    }
  }

  return {
    width,
    height,
    rNorm: normalizeZeroMeanUnitVar(r, width, height),
    gNorm: normalizeZeroMeanUnitVar(g, width, height),
    bNorm: normalizeZeroMeanUnitVar(b, width, height),
    edgeNorm: normalizeZeroMeanUnitVar(edge, width, height),
    coarseNorm: normalizeFlatZeroMeanUnitVar(coarse),
    coarseCount,
    validRatio: innerCount > 0 ? validCount / innerCount : 0,
  };
}

/**
 * Computes a normalized similarity score in [0, 1] between two frame descriptors
 * using zero-mean normalized cross-correlation (NCC) on RGB, Sobel edges, and 4x4 coarse structure.
 */
export function computeFrameSimilarityScore(
  target: FrameMatchDescriptor,
  candidate: FrameMatchDescriptor,
): number {
  const { width, height } = target;
  if (candidate.width !== width || candidate.height !== height) return 0;

  let dotR = 0;
  let dotG = 0;
  let dotB = 0;
  let dotEdge = 0;
  let count = 0;
  for (let y = 2; y < height - 2; y++) {
    const row = y * width;
    for (let x = 2; x < width - 2; x++) {
      const i = row + x;
      dotR += target.rNorm[i] * candidate.rNorm[i];
      dotG += target.gNorm[i] * candidate.gNorm[i];
      dotB += target.bNorm[i] * candidate.bNorm[i];
      dotEdge += target.edgeNorm[i] * candidate.edgeNorm[i];
      count++;
    }
  }
  if (count === 0) return 0;

  const nccR = Math.max(-1, Math.min(1, dotR / count));
  const nccG = Math.max(-1, Math.min(1, dotG / count));
  const nccB = Math.max(-1, Math.min(1, dotB / count));
  const nccRgb = (nccR + nccG + nccB) / 3;
  const nccEdge = Math.max(-1, Math.min(1, dotEdge / count));

  let nccCoarse = 0;
  if (target.coarseCount > 0 && candidate.coarseCount === target.coarseCount) {
    let dotCoarse = 0;
    for (let i = 0; i < target.coarseCount; i++) {
      dotCoarse += target.coarseNorm[i] * candidate.coarseNorm[i];
    }
    nccCoarse = Math.max(-1, Math.min(1, dotCoarse / target.coarseCount));
  }

  const base =
    0.40 * ((nccRgb + 1) * 0.5)
    + 0.35 * ((nccEdge + 1) * 0.5)
    + 0.25 * ((nccCoarse + 1) * 0.5);
  const covFactor = candidate.validRatio >= 0.35 ? 1 : candidate.validRatio / 0.35;
  return Math.max(0, Math.min(1, base * covFactor));
}

export interface ImageKeypoint {
  u: number;
  v: number;
  x: number;
  y: number;
  response: number;
  angle: number;
  descriptor: Float32Array;
}

export interface ImageFeatureSet {
  width: number;
  height: number;
  keypoints: ImageKeypoint[];
}

export interface FeatureMatch {
  targetU: number;
  targetV: number;
  candU: number;
  candV: number;
  distance: number;
}

function isInCenterMask(x: number, y: number, w: number, h: number): boolean {
  return x >= w * 0.34 && x <= w * 0.66 && y >= h * 0.2;
}

function sampleBilinear(arr: Float32Array, w: number, h: number, fx: number, fy: number): number {
  const x0 = Math.max(0, Math.min(w - 2, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(h - 2, Math.floor(fy)));
  const tx = Math.max(0, Math.min(1, fx - x0));
  const ty = Math.max(0, Math.min(1, fy - y0));
  const r0 = y0 * w;
  const r1 = r0 + w;
  const v00 = arr[r0 + x0];
  const v10 = arr[r0 + x0 + 1];
  const v01 = arr[r1 + x0];
  const v11 = arr[r1 + x0 + 1];
  return (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
}

/**
 * Extracts Harris-corner keypoints with orientation-normalized 32-dim (4x4 intensity + gradient magnitude)
 * descriptors directly in the browser for feature-based camera localization.
 */
export function extractImageFeatures(
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  width = 320,
  height = 180,
  maxKeypoints = 260,
  options?: { maskCenter?: boolean },
): ImageFeatureSet {
  const entry = getDescriptorCanvas(width, height);
  if (!entry) return { width, height, keypoints: [] };

  const maskCenter = options?.maskCenter ?? false;
  const { ctx } = entry;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;

  const n = width * height;
  const luma = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const idx = i * 4;
    luma[i] = 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
  }

  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  const gMag = new Float32Array(n);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const dx =
        -luma[(y - 1) * width + (x - 1)] + luma[(y - 1) * width + (x + 1)]
        - 2 * luma[y * width + (x - 1)] + 2 * luma[y * width + (x + 1)]
        - luma[(y + 1) * width + (x - 1)] + luma[(y + 1) * width + (x + 1)];
      const dy =
        -luma[(y - 1) * width + (x - 1)] - 2 * luma[(y - 1) * width + x] - luma[(y - 1) * width + (x + 1)]
        + luma[(y + 1) * width + (x - 1)] + 2 * luma[(y + 1) * width + x] + luma[(y + 1) * width + (x + 1)];
      gx[i] = dx;
      gy[i] = dy;
      gMag[i] = Math.hypot(dx, dy);
    }
  }

  const margin = 10;
  const resp = new Float32Array(n);
  let maxResp = 0;
  for (let y = margin; y < height - margin; y++) {
    for (let x = margin; x < width - margin; x++) {
      if (maskCenter && isInCenterMask(x, y, width, height)) continue;
      let sxx = 0;
      let syy = 0;
      let sxy = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const row = (y + dy) * width;
        for (let dx = -1; dx <= 1; dx++) {
          const k = row + (x + dx);
          const ix = gx[k];
          const iy = gy[k];
          sxx += ix * ix;
          syy += iy * iy;
          sxy += ix * iy;
        }
      }
      const det = sxx * syy - sxy * sxy;
      const trace = sxx + syy;
      const r = det - 0.04 * trace * trace;
      if (r > 0) {
        resp[y * width + x] = r;
        if (r > maxResp) maxResp = r;
      }
    }
  }

  if (maxResp <= 1) return { width, height, keypoints: [] };
  const minResp = Math.max(1e4, maxResp * 0.004);

  // 16x9 spatial grid NMS (5x5 local peak, max 3 corners per cell) for even image coverage
  const cols = 16;
  const rows = 9;
  const cellW = width / cols;
  const cellH = height / rows;
  const cellBuckets: Array<Array<{ x: number; y: number; r: number }>> = Array.from(
    { length: cols * rows },
    () => [],
  );

  for (let y = margin; y < height - margin; y++) {
    for (let x = margin; x < width - margin; x++) {
      const r = resp[y * width + x];
      if (r < minResp) continue;
      let isPeak = true;
      for (let dy = -2; dy <= 2 && isPeak; dy++) {
        const row = (y + dy) * width;
        for (let dx = -2; dx <= 2; dx++) {
          if (dx === 0 && dy === 0) continue;
          if (resp[row + x + dx] > r) {
            isPeak = false;
            break;
          }
        }
      }
      if (!isPeak) continue;
      const cx = Math.min(cols - 1, Math.floor(x / cellW));
      const cy = Math.min(rows - 1, Math.floor(y / cellH));
      cellBuckets[cy * cols + cx].push({ x, y, r });
    }
  }

  const candidates: Array<{ x: number; y: number; r: number }> = [];
  for (const bucket of cellBuckets) {
    if (bucket.length === 0) continue;
    bucket.sort((a, b) => b.r - a.r);
    for (let i = 0; i < Math.min(3, bucket.length); i++) {
      candidates.push(bucket[i]);
    }
  }
  candidates.sort((a, b) => b.r - a.r);
  const chosen = candidates.slice(0, maxKeypoints);

  const keypoints: ImageKeypoint[] = [];
  const sampleOffsets = [-6, -2, 2, 6];

  for (const kp of chosen) {
    // Dominant gradient orientation from 7x7 neighborhood
    let mx = 0;
    let my = 0;
    for (let dy = -3; dy <= 3; dy++) {
      const row = (kp.y + dy) * width;
      for (let dx = -3; dx <= 3; dx++) {
        mx += gx[row + kp.x + dx];
        my += gy[row + kp.x + dx];
      }
    }
    const angle = Math.atan2(my, mx);
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);

    // Rotated 4x4 grid (radius ~8 px): 16 normalized intensities + 16 normalized gradient magnitudes = 32-dim
    const intensities = new Float32Array(16);
    const mags = new Float32Array(16);
    let idx = 0;
    let sumI = 0;
    let sumM = 0;
    for (let oy = 0; oy < 4; oy++) {
      const ly = sampleOffsets[oy];
      for (let ox = 0; ox < 4; ox++) {
        const lx = sampleOffsets[ox];
        const sx = kp.x + lx * cosA - ly * sinA;
        const sy = kp.y + lx * sinA + ly * cosA;
        const iv = sampleBilinear(luma, width, height, sx, sy);
        const mv = sampleBilinear(gMag, width, height, sx, sy);
        intensities[idx] = iv;
        mags[idx] = mv;
        sumI += iv;
        sumM += mv;
        idx++;
      }
    }

    const meanI = sumI / 16;
    const meanM = sumM / 16;
    const desc = new Float32Array(32);
    let normISq = 0;
    let normMSq = 0;
    for (let i = 0; i < 16; i++) {
      const di = intensities[i] - meanI;
      const dm = mags[i] - meanM;
      desc[i] = di;
      desc[16 + i] = dm;
      normISq += di * di;
      normMSq += dm * dm;
    }
    const invNormI = normISq > 1e-4 ? 1 / Math.sqrt(normISq) : 0;
    const invNormM = normMSq > 1e-4 ? 1 / Math.sqrt(normMSq) : 0;
    for (let i = 0; i < 16; i++) {
      desc[i] *= invNormI;
      desc[16 + i] *= invNormM;
    }
    // Final L2 normalize to unit length
    let totalSq = 0;
    for (let i = 0; i < 32; i++) totalSq += desc[i] * desc[i];
    if (totalSq < 1e-4) continue;
    const invTotal = 1 / Math.sqrt(totalSq);
    for (let i = 0; i < 32; i++) desc[i] *= invTotal;

    keypoints.push({
      u: kp.x / width,
      v: kp.y / height,
      x: kp.x,
      y: kp.y,
      response: kp.r,
      angle,
      descriptor: desc,
    });
  }

  return { width, height, keypoints };
}

/**
 * Matches two ImageFeatureSets using L2 descriptor distance, Lowe's ratio test,
 * and mutual nearest-neighbor cross-checking.
 */
export function matchImageFeatures(
  target: ImageFeatureSet,
  candidate: ImageFeatureSet,
  ratioThreshold = 0.80,
): FeatureMatch[] {
  const tk = target.keypoints;
  const ck = candidate.keypoints;
  if (tk.length === 0 || ck.length === 0) return [];

  // Precompute reverse best index (cand -> target) for mutual cross-check
  const revBest = new Int32Array(ck.length);
  revBest.fill(-1);
  const revBestDist = new Float32Array(ck.length);
  revBestDist.fill(Number.POSITIVE_INFINITY);

  const distBuf = new Float32Array(ck.length);
  const forwardBest = new Int32Array(tk.length);
  forwardBest.fill(-1);
  const forwardBestDist = new Float32Array(tk.length);

  for (let i = 0; i < tk.length; i++) {
    const dt = tk[i].descriptor;
    let bestIdx = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    let secondDist = Number.POSITIVE_INFINITY;

    for (let j = 0; j < ck.length; j++) {
      const dc = ck[j].descriptor;
      let sumSq = 0;
      for (let d = 0; d < 32; d++) {
        const diff = dt[d] - dc[d];
        sumSq += diff * diff;
      }
      const dist = Math.sqrt(sumSq);
      distBuf[j] = dist;

      if (dist < bestDist) {
        secondDist = bestDist;
        bestDist = dist;
        bestIdx = j;
      } else if (dist < secondDist) {
        secondDist = dist;
      }

      if (dist < revBestDist[j]) {
        revBestDist[j] = dist;
        revBest[j] = i;
      }
    }

    if (bestIdx >= 0 && bestDist < secondDist * ratioThreshold) {
      forwardBest[i] = bestIdx;
      forwardBestDist[i] = bestDist;
    }
  }

  const matches: FeatureMatch[] = [];
  for (let i = 0; i < tk.length; i++) {
    const j = forwardBest[i];
    if (j >= 0 && revBest[j] === i) {
      matches.push({
        targetU: tk[i].u,
        targetV: tk[i].v,
        candU: ck[j].u,
        candV: ck[j].v,
        distance: forwardBestDist[i],
      });
    }
  }
  matches.sort((a, b) => a.distance - b.distance);
  return matches;
}

export interface ChamferEdgeTarget {
  width: number;
  height: number;
  distField: Float32Array;
  edgeIndices: Int32Array;
  maskCenter: boolean;
}

const CHAMFER_MAX_DIST = 18;

function extractBinaryEdges(
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  width: number,
  height: number,
  maskCenter: boolean,
): { binary: Uint8Array; edgeIndices: Int32Array } {
  const n = width * height;
  const entry = getDescriptorCanvas(width, height);
  if (!entry) return { binary: new Uint8Array(n), edgeIndices: new Int32Array(0) };

  const { ctx } = entry;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;

  const luma = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const idx = i * 4;
    luma[i] = 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
  }

  const mag = new Float32Array(n);
  const samples: number[] = [];
  for (let y = 2; y < height - 2; y++) {
    for (let x = 2; x < width - 2; x++) {
      if (maskCenter && isInCenterMask(x, y, width, height)) continue;
      const gx =
        -luma[(y - 1) * width + (x - 1)] + luma[(y - 1) * width + (x + 1)]
        - 2 * luma[y * width + (x - 1)] + 2 * luma[y * width + (x + 1)]
        - luma[(y + 1) * width + (x - 1)] + luma[(y + 1) * width + (x + 1)];
      const gy =
        -luma[(y - 1) * width + (x - 1)] - 2 * luma[(y - 1) * width + x] - luma[(y - 1) * width + (x + 1)]
        + luma[(y + 1) * width + (x - 1)] + 2 * luma[(y + 1) * width + x] + luma[(y + 1) * width + (x + 1)];
      const m = Math.hypot(gx, gy);
      mag[y * width + x] = m;
      if ((x + y) % 2 === 0) samples.push(m);
    }
  }

  samples.sort((a, b) => a - b);
  const p85 = samples.length > 0 ? samples[Math.floor(samples.length * 0.85)] : 60;
  const thresh = Math.max(40, p85);

  const binary = new Uint8Array(n);
  const idxList: number[] = [];
  for (let i = 0; i < n; i++) {
    if (mag[i] >= thresh) {
      binary[i] = 1;
      idxList.push(i);
    }
  }
  return { binary, edgeIndices: Int32Array.from(idxList) };
}

function computeChamferDistField(binary: Uint8Array, width: number, height: number): Float32Array {
  const n = width * height;
  const dist = new Float32Array(n);
  for (let i = 0; i < n; i++) dist[i] = binary[i] ? 0 : CHAMFER_MAX_DIST;
  const diag = Math.SQRT2;

  // Forward pass
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      let d = dist[i];
      if (d === 0) continue;
      if (x > 0) d = Math.min(d, dist[i - 1] + 1);
      if (y > 0) {
        d = Math.min(d, dist[i - width] + 1);
        if (x > 0) d = Math.min(d, dist[i - width - 1] + diag);
        if (x < width - 1) d = Math.min(d, dist[i - width + 1] + diag);
      }
      dist[i] = d;
    }
  }

  // Backward pass
  for (let y = height - 1; y >= 0; y--) {
    const row = y * width;
    for (let x = width - 1; x >= 0; x--) {
      const i = row + x;
      let d = dist[i];
      if (d === 0) continue;
      if (x < width - 1) d = Math.min(d, dist[i + 1] + 1);
      if (y < height - 1) {
        d = Math.min(d, dist[i + width] + 1);
        if (x < width - 1) d = Math.min(d, dist[i + width + 1] + diag);
        if (x > 0) d = Math.min(d, dist[i + width - 1] + diag);
      }
      dist[i] = Math.min(CHAMFER_MAX_DIST, d);
    }
  }
  return dist;
}

/**
 * Builds a 2-pass Chamfer distance field from strong Sobel edges of a video frame.
 */
export function extractChamferEdgeTarget(
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  width = 160,
  height = 90,
  maskCenter = false,
): ChamferEdgeTarget {
  const { binary, edgeIndices } = extractBinaryEdges(source, width, height, maskCenter);
  return {
    width,
    height,
    distField: computeChamferDistField(binary, width, height),
    edgeIndices,
    maskCenter,
  };
}

/**
 * Computes symmetric mean Chamfer edge distance between a precomputed video edge target
 * and a rendered 3DGS canvas (lower is better; 0 = exact edge alignment).
 */
export function computeChamferEdgeLoss(
  target: ChamferEdgeTarget,
  splatCanvas: HTMLCanvasElement,
): number {
  const { width, height, distField: targetDist, edgeIndices: targetEdges, maskCenter } = target;
  const { binary: candBin, edgeIndices: candEdges } = extractBinaryEdges(
    splatCanvas,
    width,
    height,
    maskCenter,
  );
  if (candEdges.length < 25 || targetEdges.length < 15) return CHAMFER_MAX_DIST + 4;

  const candDist = computeChamferDistField(candBin, width, height);

  let sumCandToTarget = 0;
  for (let i = 0; i < candEdges.length; i++) {
    sumCandToTarget += targetDist[candEdges[i]];
  }
  let sumTargetToCand = 0;
  for (let i = 0; i < targetEdges.length; i++) {
    sumTargetToCand += candDist[targetEdges[i]];
  }

  return 0.5 * (sumCandToTarget / candEdges.length + sumTargetToCand / targetEdges.length);
}
