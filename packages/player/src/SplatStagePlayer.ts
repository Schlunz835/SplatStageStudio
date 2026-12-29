import {
  SingleFileSpvProvider,
  createAssetProviderFromUrl,
  evaluateTimeline,
  findPreviousSentenceBoundaryUs,
  formatDurationShort,
  isImageAssetMime,
  parseWebVtt,
  planReturnPath,
  projectWorldToScreen,
  quatSlerp,
  resolveSlidingCollision,
  rotateVec3ByQuat,
  smoothstep,
  usToSec,
  vec3Dist,
  vec3Lerp,
  type AssetProvider,
  type FrameState,
  type Hotspot,
  type NavigationMode,
  type Quat,
  type ReturnPathPlan,
  type SpvManifest,
  type TimeUs,
  type Vec3,
} from '@splatstage/core';
import {
  AdaptiveQualityController,
  AudioMixerEngine,
  PlayCanvasSplatAdapter,
  SingleCanvasCompositor,
  SparkSplatAdapter,
  type QualityTier,
  type SplatRendererAdapter,
} from '@splatstage/renderer';
import { FreeRoamInputController } from './inputController.js';
import { PlayerStateMachine } from './stateMachine.js';

export type AssetUrlResolver = (logicalPath: string) => Promise<string> | string;

interface ReturnAnimState {
  plan: ReturnPathPlan;
  fromRot: Quat;
  toRot: Quat;
  fromFov: number;
  toFov: number;
  elapsedUs: number;
  returnToPaused: boolean;
}

const STYLES = `
:host {
  display: block;
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 360px;
  background: #070a10;
  color: #f8fafc;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  overflow: hidden;
  user-select: none;
}
:host(.pseudo-fullscreen) {
  position: fixed !important;
  inset: 0 !important;
  z-index: 99999 !important;
  width: 100vw !important;
  height: 100vh !important;
}
.stage-wrap {
  position: relative;
  width: 100%;
  height: 100%;
}
canvas.display {
  width: 100%;
  height: 100%;
  display: block;
  touch-action: none;
  cursor: grab;
}
canvas.display:active {
  cursor: grabbing;
}
.hidden-surface {
  position: absolute;
  width: 2px;
  height: 2px;
  opacity: 0;
  pointer-events: none;
}
.poster-layer {
  position: absolute;
  inset: 0;
  z-index: 6;
  background-size: cover;
  background-position: center;
  background-color: #070a10;
  display: none;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
.buffer-pill {
  background: rgba(12, 17, 27, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.2);
  padding: 10px 18px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
  color: #f8fafc;
}
.measure-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 9;
}
.hotspot-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 11;
  overflow: hidden;
}
.hs-pin {
  position: absolute;
  transform: translate(-50%, -50%);
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 999px;
  background: rgba(12, 17, 27, 0.88);
  border: 1.5px solid var(--brand-color, #ff6b00);
  color: #fff;
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
  transition: transform 0.12s ease;
}
.hs-pin:hover {
  transform: translate(-50%, -50%) scale(1.06);
  background: var(--brand-color, #ff6b00);
}
.hud-top {
  position: absolute;
  top: 12px;
  left: 12px;
  right: 12px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  pointer-events: none;
  z-index: 14;
}
.badge {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: rgba(12, 17, 27, 0.84);
  border: 1px solid rgba(255, 255, 255, 0.14);
  backdrop-filter: blur(10px);
}
.badge-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #3b82f6;
}
.badge.is-3d .badge-dot {
  background: #22c55e;
}
.top-actions {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
  pointer-events: auto;
}
.pill-btn {
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(12, 17, 27, 0.84);
  color: #f8fafc;
  padding: 5px 11px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.pill-btn:hover { background: rgba(30, 41, 59, 0.95); }
.pill-btn.active { background: var(--brand-color, #ff6b00); border-color: transparent; }

.overlay-cards {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 12;
}
.overlay-card {
  position: absolute;
  background: rgba(12, 17, 27, 0.84);
  border-left: 3px solid var(--brand-color, #ff6b00);
  backdrop-filter: blur(8px);
  padding: 8px 14px;
  border-radius: 6px;
  max-width: 340px;
}
.overlay-card.bottom-left { left: 16px; bottom: 82px; }
.overlay-card.bottom-center { left: 50%; bottom: 82px; transform: translateX(-50%); text-align: center; border-left: none; border-bottom: 3px solid var(--brand-color, #ff6b00); }
.overlay-card.top-left { left: 16px; top: 56px; }
.overlay-card strong { display: block; font-size: 13.5px; color: #f8fafc; }
.overlay-card span { display: block; font-size: 11.5px; color: #cbd5e1; margin-top: 2px; }

.center-prompt {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  z-index: 18;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  text-align: center;
  background: rgba(7, 10, 16, 0.72);
  padding: 20px 28px;
  border-radius: 16px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  backdrop-filter: blur(10px);
}
.big-play {
  width: 68px;
  height: 68px;
  border-radius: 50%;
  border: 2px solid rgba(255,255,255,0.3);
  background: rgba(15, 23, 42, 0.9);
  color: #fff;
  font-size: 24px;
  cursor: pointer;
  display: grid;
  place-items: center;
}
.big-play:hover { background: var(--brand-color, #ff6b00); }
.ended-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: center;
}

.toast {
  position: absolute;
  top: 56px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 24;
  background: rgba(15, 23, 42, 0.94);
  border: 1px solid rgba(255, 255, 255, 0.2);
  padding: 8px 14px;
  border-radius: 10px;
  font-size: 12.5px;
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: 90%;
}
.toast button {
  background: var(--brand-color, #ff6b00);
  color: #fff;
  border: none;
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.return-btn {
  position: absolute;
  bottom: 84px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 18;
  background: var(--brand-color, #ff6b00);
  color: #fff;
  border: none;
  border-radius: 999px;
  padding: 9px 18px;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}

.coach-mark {
  position: absolute;
  bottom: 128px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 16;
  background: rgba(15, 23, 42, 0.9);
  border: 1px solid rgba(34, 197, 94, 0.55);
  color: #ecfdf5;
  padding: 7px 14px;
  border-radius: 999px;
  font-size: 12px;
  pointer-events: none;
  white-space: nowrap;
}

.subtitles {
  position: absolute;
  bottom: 84px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 13;
  max-width: 78%;
  background: rgba(0, 0, 0, 0.8);
  padding: 6px 12px;
  border-radius: 6px;
  font-size: 14px;
  line-height: 1.4;
  text-align: center;
  pointer-events: none;
}

.joystick {
  position: absolute;
  left: 18px;
  bottom: 92px;
  width: 84px;
  height: 84px;
  border-radius: 50%;
  background: rgba(15, 23, 42, 0.65);
  border: 1.5px solid rgba(255, 255, 255, 0.25);
  z-index: 19;
  touch-action: none;
  display: none;
  align-items: center;
  justify-content: center;
}
.joystick-knob {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: var(--brand-color, #ff6b00);
  box-shadow: 0 2px 10px rgba(0,0,0,0.45);
  pointer-events: none;
}

.controls {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 20;
  padding: 10px 14px 12px;
  background: linear-gradient(transparent, rgba(7, 10, 16, 0.95) 35%);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.chapter-strip {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
}
.chapter-chip {
  background: rgba(15, 23, 42, 0.8);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #cbd5e1;
  border-radius: 999px;
  padding: 2px 9px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.chapter-chip.active {
  background: var(--brand-color, #ff6b00);
  border-color: transparent;
  color: #fff;
}
.timeline-bar {
  position: relative;
  height: 10px;
  background: rgba(255, 255, 255, 0.16);
  border-radius: 999px;
  cursor: pointer;
  overflow: hidden;
}
.seg-block {
  position: absolute;
  top: 0;
  bottom: 0;
  opacity: 0.48;
}
.seg-block.video { background: #3b82f6; }
.seg-block.splat { background: #22c55e; }
.chapter-tick {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: rgba(255, 255, 255, 0.85);
  pointer-events: none;
  z-index: 2;
}
.progress-fill {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  background: var(--brand-color, #ff6b00);
  pointer-events: none;
}
.controls-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
}
.controls-left, .controls-right {
  display: flex;
  align-items: center;
  gap: 6px;
}
.icon-btn {
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #f8fafc;
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  cursor: pointer;
}
.icon-btn:hover { background: rgba(255, 255, 255, 0.18); }
.icon-btn.active { background: var(--brand-color, #ff6b00); border-color: transparent; }

.minimap {
  position: absolute;
  right: 14px;
  bottom: 86px;
  width: 176px;
  height: 176px;
  border-radius: 10px;
  background: rgba(10, 15, 26, 0.9);
  border: 1px solid rgba(255, 255, 255, 0.18);
  z-index: 18;
  overflow: hidden;
  cursor: crosshair;
}
.hotspot-card {
  position: absolute;
  left: 16px;
  bottom: 86px;
  max-width: 310px;
  background: rgba(15, 23, 42, 0.95);
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 10px;
  padding: 12px;
  z-index: 23;
  font-size: 12.5px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
}
.hotspot-card h4 { margin: 0 0 6px; font-size: 14px; }
.hotspot-card p { margin: 0 0 8px; color: #cbd5e1; line-height: 1.4; }
.hotspot-card ul { margin: 0 0 8px; padding-left: 16px; color: #e2e8f0; font-size: 11.5px; }
.cta-link {
  display: inline-block;
  background: var(--brand-color, #ff6b00);
  color: #fff;
  text-decoration: none;
  border: none;
  padding: 5px 10px;
  border-radius: 6px;
  font-weight: 600;
  font-size: 12px;
  cursor: pointer;
}
`;

export class SplatStagePlayerElement extends HTMLElement {
  public static get observedAttributes(): string[] {
    return ['src', 'quality', 'renderer', 'free-mode', 'brand-color', 'lang'];
  }

  private shadow: ShadowRoot;
  private wrapEl!: HTMLDivElement;
  private displayCanvas!: HTMLCanvasElement;
  private splatCanvas!: HTMLCanvasElement;
  private videoEl!: HTMLVideoElement;
  private fallbackVideoEl!: HTMLVideoElement;

  private sm = new PlayerStateMachine();
  private compositor = new SingleCanvasCompositor();
  private audio = new AudioMixerEngine();
  private quality = new AdaptiveQualityController();
  private adapter: SplatRendererAdapter = new SparkSplatAdapter();
  private currentBackend: 'spark' | 'playcanvas' = 'spark';
  private backendReadyPromise: Promise<void> = Promise.resolve();
  private inputCtrl: FreeRoamInputController | null = null;
  private detachDisplayCtxListeners: (() => void) | null = null;
  private detachSplatCtxListeners: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private onVisChange: (() => void) | null = null;

  private provider: AssetProvider | null = null;
  private manifest: SpvManifest | null = null;
  private urlResolver: AssetUrlResolver | null = null;

  private playheadUs: TimeUs = 0;
  private lastRafMs = 0;
  private rafId: number | null = null;
  private dirty = true;
  private activeVideoAssetId: string | null = null;
  private activeImageAssetId: string | null = null;
  private imageEl: HTMLImageElement = (() => {
    const img = new Image();
    img.onload = () => {
      this.dirty = true;
    };
    return img;
  })();
  private activeFallbackSrc: string | null = null;
  private activeVariantSplatId: string | null = null;
  private selectedVariant = 'default';
  private loadedSplats = new Set<string>();
  private loadingSplats = new Set<string>();
  private failedSplats = new Set<string>();
  private loadedFloorplans = new Map<string, HTMLImageElement>();

  private currentNavMode: NavigationMode = 'walk';
  private returnAnim: ReturnAnimState | null = null;
  private wasPausedBeforeFreeRoam = false;
  private enteredFreeRoamAtMs = 0;
  private pausedAtWaypointZoneId: string | null = null;
  private inactivityUs = 0;
  private coachShown = false;
  private subtitlesEnabled = true;
  private minimapOpen = false;
  private joystickVisible = false;
  private measureMode = false;
  private measurePts: Vec3[] = [];
  private selectedHotspot: Hotspot | null = null;
  private lastChapterId: string | null = null;
  private lastFrameState: FrameState | null = null;
  private lastAppliedTier: QualityTier | null = null;
  private lastAppliedDpr = 0;
  private lastAppliedBudget = 0;
  private toastTimer: number | null = null;
  private hotspotPinEls = new Map<string, HTMLButtonElement>();
  private lastOverlaySignature = '';
  private lastQualityLabelUpdateMs = 0;

  // DOM refs
  private posterEl!: HTMLDivElement;
  private bufferPillEl!: HTMLDivElement;
  private measureSvgEl!: SVGSVGElement;
  private hotspotLayerEl!: HTMLDivElement;
  private overlayCardsEl!: HTMLDivElement;
  private badgeEl!: HTMLDivElement;
  private centerPromptEl!: HTMLDivElement;
  private toastEl!: HTMLDivElement;
  private returnBtnEl!: HTMLButtonElement;
  private coachEl!: HTMLDivElement;
  private subtitleEl!: HTMLDivElement;
  private chapterStripEl!: HTMLDivElement;
  private timelineBarEl!: HTMLDivElement;
  private progressFillEl!: HTMLDivElement;
  private timeLabelEl!: HTMLSpanElement;
  private playBtnEl!: HTMLButtonElement;
  private subBtnEl!: HTMLButtonElement;
  private joystickEl!: HTMLDivElement;
  private joystickKnobEl!: HTMLDivElement;
  private minimapWrapEl!: HTMLDivElement;
  private minimapCanvas!: HTMLCanvasElement;
  private hotspotCardEl!: HTMLDivElement;
  private variantSelectEl!: HTMLSelectElement;
  private measureBtnEl!: HTMLButtonElement;
  private joystickBtnEl!: HTMLButtonElement;
  private qualityBadgeEl!: HTMLSpanElement;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
    this.buildDom();
  }

  public connectedCallback(): void {
    this.quality = new AdaptiveQualityController({
      forcedTier: this.readQualityAttr(),
      onTierChange: (snap) => {
        const renderConfigChanged =
          snap.tier !== this.lastAppliedTier ||
          snap.dpr !== this.lastAppliedDpr ||
          snap.splatBudget !== this.lastAppliedBudget;

        if (renderConfigChanged) {
          this.lastAppliedTier = snap.tier;
          this.lastAppliedDpr = snap.dpr;
          this.lastAppliedBudget = snap.splatBudget;
          this.adapter.setSplatBudget(snap.splatBudget);
          this.adapter.setMaxSh?.(snap.tier === 'lite' ? 0 : 1);
          this.adapter.resize(this.clientWidth || 1280, this.clientHeight || 720, snap.dpr);
          this.compositor.resize(this.clientWidth || 1280, this.clientHeight || 720, snap.dpr);
          this.dirty = true;
        }
        this.updateQualityBadgeText(snap);
      },
      onContextLost: () => {
        this.showToast('WebGL-Kontext unterbrochen – stelle Szene wieder her…');
      },
      onContextRestored: () => {
        this.toastEl.style.display = 'none';
        void this.reloadCurrentSplat();
      },
    });

    const initialRenderer = this.getAttribute('renderer') === 'playcanvas' ? 'playcanvas' : 'spark';
    void this.initRendererAndLoop(initialRenderer);

    const src = this.getAttribute('src');
    if (src) {
      void this.loadUrl(src);
    }
  }

  public disconnectedCallback(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    if (this.onVisChange) document.removeEventListener('visibilitychange', this.onVisChange);
    this.resizeObserver?.disconnect();
    this.detachDisplayCtxListeners?.();
    this.detachSplatCtxListeners?.();
    this.inputCtrl?.dispose();
    this.compositor.dispose();
    this.adapter.dispose();
    this.audio.dispose();
    this.provider?.dispose();
  }

  public attributeChangedCallback(name: string, _oldVal: string | null, newVal: string | null): void {
    if (name === 'brand-color' && newVal) {
      this.style.setProperty('--brand-color', newVal);
    } else if (name === 'src' && newVal && this.isConnected) {
      void this.loadUrl(newVal);
    } else if (name === 'quality') {
      this.quality.setForcedTier(this.readQualityAttr());
    } else if (name === 'renderer' && (newVal === 'spark' || newVal === 'playcanvas') && this.isConnected) {
      if (newVal !== this.currentBackend) {
        void this.setRendererBackend(newVal);
      }
    }
  }

  private readQualityAttr(): 'auto' | 'lite' | 'high' | 'fallback-video' {
    const q = this.getAttribute('quality');
    if (q === 'lite' || q === 'high' || q === 'fallback-video') return q;
    return 'auto';
  }

  private updateQualityBadgeText(snap: ReturnType<AdaptiveQualityController['getSnapshot']>): void {
    if (!this.qualityBadgeEl) return;
    if (snap.tier === 'fallback-video') {
      this.qualityBadgeEl.textContent = '720p Fallback';
    } else if (snap.idlePaused) {
      this.qualityBadgeEl.textContent = `${snap.tier.toUpperCase()} · IDLE`;
    } else {
      this.qualityBadgeEl.textContent = `${snap.tier.toUpperCase()} · ${snap.fps} fps`;
    }
  }

  private buildDom(): void {
    const style = document.createElement('style');
    style.textContent = STYLES;

    const wrap = document.createElement('div');
    wrap.className = 'stage-wrap';
    wrap.innerHTML = `
      <canvas class="display"></canvas>
      <canvas class="hidden-surface splat-surface" width="1280" height="720"></canvas>
      <video class="hidden-surface vid-main" playsinline crossorigin="anonymous"></video>
      <video class="hidden-surface vid-fallback" playsinline muted crossorigin="anonymous"></video>

      <div class="poster-layer"><div class="buffer-pill">Lade 3D-Raum…</div></div>
      <svg class="measure-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none"></svg>
      <div class="hotspot-layer"></div>
      <div class="overlay-cards"></div>

      <div class="hud-top">
        <div class="badge"><span class="badge-dot"></span><span class="badge-text">Bereit</span></div>
        <div class="top-actions">
          <select class="pill-btn variant-sel" style="display:none" title="Raumvariante wählen"></select>
          <button class="pill-btn measure-btn" title="Virtuelles Ca.-Maßband">📏 Messen</button>
          <button class="pill-btn minimap-btn">🗺 Grundriss</button>
          <button class="pill-btn joy-btn" title="Touch-Joystick ein/ausblenden">🕹 Pad</button>
          <span class="badge quality-badge">AUTO</span>
        </div>
      </div>

      <div class="hotspot-card" style="display:none"></div>

      <div class="center-prompt" style="display:none">
        <button class="big-play" aria-label="Tour starten">▶</button>
        <div class="prompt-caption" style="font-size:13px;color:#cbd5e1">Klicken für interaktive Raumtour</div>
        <div class="ended-actions" style="display:none">
          <button class="pill-btn active replay-btn">↺ Nochmal abspielen</button>
          <button class="pill-btn explore-end-btn">✦ Raum weiter erkunden</button>
        </div>
      </div>

      <div class="toast" style="display:none">
        <span class="toast-msg"></span>
        <button class="toast-btn" style="display:none"></button>
      </div>

      <div class="coach-mark" style="display:none">✋ Ziehen zum Umsehen · WASD / Doppeltipp zum Gehen</div>
      <button class="return-btn" style="display:none">↩ Zurück zur geführten Tour</button>
      <div class="subtitles" style="display:none"></div>

      <div class="joystick"><div class="joystick-knob"></div></div>

      <div class="minimap" style="display:none">
        <canvas width="176" height="176"></canvas>
      </div>

      <div class="controls">
        <div class="chapter-strip"></div>
        <div class="timeline-bar"><div class="progress-fill" style="width:0%"></div></div>
        <div class="controls-row">
          <div class="controls-left">
            <button class="icon-btn play-btn" aria-label="Abspielen/Pause">▶</button>
            <span class="time-label">0:00.0 / 0:00.0</span>
          </div>
          <div class="controls-right">
            <button class="icon-btn mute-btn" title="Ton ein/aus">🔊</button>
            <button class="icon-btn sub-btn active" title="Untertitel ein/aus (C)">CC</button>
            <button class="icon-btn fs-btn" title="Vollbild (F)">⛶</button>
          </div>
        </div>
      </div>
    `;

    this.shadow.append(style, wrap);
    this.wrapEl = wrap;
    this.displayCanvas = wrap.querySelector('canvas.display')!;
    this.splatCanvas = wrap.querySelector('canvas.splat-surface')!;
    this.videoEl = wrap.querySelector('video.vid-main')!;
    this.fallbackVideoEl = wrap.querySelector('video.vid-fallback')!;

    this.posterEl = wrap.querySelector('.poster-layer')!;
    this.bufferPillEl = wrap.querySelector('.buffer-pill')!;
    this.measureSvgEl = wrap.querySelector('.measure-svg')!;
    this.hotspotLayerEl = wrap.querySelector('.hotspot-layer')!;
    this.overlayCardsEl = wrap.querySelector('.overlay-cards')!;
    this.badgeEl = wrap.querySelector('.badge')!;
    this.centerPromptEl = wrap.querySelector('.center-prompt')!;
    this.toastEl = wrap.querySelector('.toast')!;
    this.returnBtnEl = wrap.querySelector('.return-btn')!;
    this.coachEl = wrap.querySelector('.coach-mark')!;
    this.subtitleEl = wrap.querySelector('.subtitles')!;
    this.chapterStripEl = wrap.querySelector('.chapter-strip')!;
    this.timelineBarEl = wrap.querySelector('.timeline-bar')!;
    this.progressFillEl = wrap.querySelector('.progress-fill')!;
    this.timeLabelEl = wrap.querySelector('.time-label')!;
    this.playBtnEl = wrap.querySelector('.play-btn')!;
    this.subBtnEl = wrap.querySelector('.sub-btn')!;
    this.joystickEl = wrap.querySelector('.joystick')!;
    this.joystickKnobEl = wrap.querySelector('.joystick-knob')!;
    this.minimapWrapEl = wrap.querySelector('.minimap')!;
    this.minimapCanvas = wrap.querySelector('.minimap canvas')!;
    this.hotspotCardEl = wrap.querySelector('.hotspot-card')!;
    this.variantSelectEl = wrap.querySelector('.variant-sel')!;
    this.measureBtnEl = wrap.querySelector('.measure-btn')!;
    this.joystickBtnEl = wrap.querySelector('.joy-btn')!;
    this.qualityBadgeEl = wrap.querySelector('.quality-badge')!;

    // Trigger redraw whenever async video load/seek completes
    const onMediaReady = () => {
      this.dirty = true;
    };
    this.videoEl.addEventListener('loadeddata', onMediaReady);
    this.videoEl.addEventListener('seeked', onMediaReady);
    this.videoEl.addEventListener('canplay', onMediaReady);
    this.fallbackVideoEl.addEventListener('loadeddata', onMediaReady);
    this.fallbackVideoEl.addEventListener('seeked', onMediaReady);

    wrap.querySelector('.big-play')!.addEventListener('click', () => this.play());
    wrap.querySelector('.replay-btn')!.addEventListener('click', () => {
      this.seekUs(0);
      this.play();
    });
    wrap.querySelector('.explore-end-btn')!.addEventListener('click', () => {
      this.centerPromptEl.style.display = 'none';
      this.enterFreeRoam();
    });
    this.playBtnEl.addEventListener('click', () => (this.sm.isPlaying() ? this.pause() : this.play()));
    this.returnBtnEl.addEventListener('click', () => this.returnToTour());

    const muteBtn = wrap.querySelector('.mute-btn')!;
    let isMuted = false;
    muteBtn.addEventListener('click', () => {
      isMuted = !isMuted;
      this.audio.setMuted(isMuted);
      this.videoEl.muted = isMuted;
      muteBtn.textContent = isMuted ? '🔇' : '🔊';
    });

    this.subBtnEl.addEventListener('click', () => {
      this.subtitlesEnabled = !this.subtitlesEnabled;
      this.subBtnEl.classList.toggle('active', this.subtitlesEnabled);
      this.dirty = true;
    });

    wrap.querySelector('.fs-btn')!.addEventListener('click', () => this.toggleFullscreen());
    wrap.querySelector('.minimap-btn')!.addEventListener('click', (e) => {
      this.minimapOpen = !this.minimapOpen;
      (e.currentTarget as HTMLElement).classList.toggle('active', this.minimapOpen);
      this.minimapWrapEl.style.display = this.minimapOpen ? 'block' : 'none';
      this.dirty = true;
    });

    this.joystickBtnEl.addEventListener('click', () => {
      this.joystickVisible = !this.joystickVisible;
      this.joystickBtnEl.classList.toggle('active', this.joystickVisible);
      this.joystickEl.style.display = this.joystickVisible ? 'flex' : 'none';
    });
    this.bindJoystickEvents();

    this.variantSelectEl.addEventListener('change', () => {
      this.selectedVariant = this.variantSelectEl.value || 'default';
      this.dispatchEvent(new CustomEvent('variantchange', { detail: { variant: this.selectedVariant } }));
      if (this.lastFrameState?.activeSplatId) {
        const sid = this.lastFrameState.activeSplatId;
        this.loadedSplats.delete(sid);
        void this.ensureSplatLoaded(sid);
      }
      this.dirty = true;
    });

    this.minimapCanvas.addEventListener('click', (e) => this.handleMinimapClick(e));

    this.measureBtnEl.addEventListener('click', () => {
      this.measureMode = !this.measureMode;
      this.measurePts = [];
      this.measureSvgEl.innerHTML = '';
      this.measureBtnEl.classList.toggle('active', this.measureMode);
      if (this.measureMode) {
        this.showToast('Maßband aktiv: 2 Punkte im 3D-Raum anklicken (Ca.-Orientierungswert ±3–8 cm).');
      } else {
        this.toastEl.style.display = 'none';
      }
      this.dirty = true;
    });

    this.timelineBarEl.addEventListener('click', (e) => {
      if (!this.manifest) return;
      const rect = this.timelineBarEl.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      this.seekUs(Math.round(frac * this.manifest.project.durationUs));
    });

    this.inputCtrl = new FreeRoamInputController(this.displayCanvas, {
      onFirst3DInput: () => this.enterFreeRoam(),
      onCameraChanged: () => {
        this.inactivityUs = 0;
        this.dirty = true;
      },
      onAttempt2DDrag: () => this.handleAttempt2DDrag(),
      onRaycastGround: (nx, ny) =>
        this.adapter.raycastGroundFallback?.(nx, ny, 0) ?? this.adapter.raycastScreen(nx, ny),
      onTapMeasurePoint: (nx, ny) => this.handleMeasureTap(nx, ny),
      onTogglePlay: () => (this.sm.isPlaying() ? this.pause() : this.play()),
      onReturnToTour: () => this.returnToTour(),
      onToggleFullscreen: () => this.toggleFullscreen(),
      onToggleSubtitles: () => {
        this.subtitlesEnabled = !this.subtitlesEnabled;
        this.subBtnEl.classList.toggle('active', this.subtitlesEnabled);
        this.dirty = true;
      },
      getIs3DAllowed: () => {
        if (this.getAttribute('free-mode') === 'off') return false;
        return (
          Boolean(this.lastFrameState?.activeSplatClip) &&
          (this.lastFrameState?.splatWeight ?? 0) > 0.45 &&
          (this.lastFrameState?.activeZone?.freeModeAllowed ?? true)
        );
      },
      getNavMode: () => this.currentNavMode,
      getWalkableArea: () => {
        const id = this.lastFrameState?.activeZone?.walkableAreaId;
        return (
          this.manifest?.spatialInteraction.walkableAreas.find((w) => w.id === id) ??
          this.manifest?.spatialInteraction.walkableAreas[0]
        );
      },
      isMeasureMode: () => this.measureMode,
    });

    this.onVisChange = () => {
      if (document.hidden && this.sm.isPlaying()) {
        this.pause();
      }
    };
    document.addEventListener('visibilitychange', this.onVisChange);
  }

  private bindJoystickEvents(): void {
    let activeId: number | null = null;
    const maxR = 26;
    const updateStick = (clientX: number, clientY: number) => {
      const rect = this.joystickEl.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      let dx = clientX - cx;
      let dy = clientY - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > maxR) {
        dx = (dx / dist) * maxR;
        dy = (dy / dist) * maxR;
      }
      this.joystickKnobEl.style.transform = `translate(${dx}px, ${dy}px)`;
      this.inputCtrl?.setJoystickVector(dx / maxR, dy / maxR);
    };
    this.joystickEl.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      activeId = e.pointerId;
      this.joystickEl.setPointerCapture(e.pointerId);
      updateStick(e.clientX, e.clientY);
    });
    this.joystickEl.addEventListener('pointermove', (e) => {
      if (activeId !== e.pointerId) return;
      updateStick(e.clientX, e.clientY);
    });
    const endStick = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return;
      activeId = null;
      this.joystickKnobEl.style.transform = 'translate(0px, 0px)';
      this.inputCtrl?.setJoystickVector(0, 0);
    };
    this.joystickEl.addEventListener('pointerup', endStick);
    this.joystickEl.addEventListener('pointercancel', endStick);
  }

  private recreateSplatCanvas(): HTMLCanvasElement {
    this.detachSplatCtxListeners?.();
    const fresh = document.createElement('canvas');
    fresh.className = 'hidden-surface splat-surface';
    fresh.width = this.clientWidth || 1280;
    fresh.height = this.clientHeight || 720;
    this.splatCanvas.replaceWith(fresh);
    this.splatCanvas = fresh;
    this.detachSplatCtxListeners = this.quality.attachCanvasContextListeners(fresh);
    return fresh;
  }

  private async initRendererAndLoop(backend: 'spark' | 'playcanvas'): Promise<void> {
    this.compositor.init(this.displayCanvas);
    this.detachDisplayCtxListeners = this.quality.attachCanvasContextListeners(this.displayCanvas);
    await this.setRendererBackend(backend, false);

    this.resizeObserver = new ResizeObserver(() => {
      const w = this.clientWidth || 1280;
      const h = this.clientHeight || 720;
      const dpr = this.quality.getSnapshot().dpr;
      this.adapter.resize(w, h, dpr);
      this.compositor.resize(w, h, dpr);
      this.dirty = true;
    });
    this.resizeObserver.observe(this);

    const loop = (nowMs: number) => {
      this.tick(nowMs);
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  public async setRendererBackend(backend: 'spark' | 'playcanvas', reloadActive = true): Promise<void> {
    const ready = (async () => {
      this.adapter.dispose();
      this.loadedSplats.clear();
      this.loadingSplats.clear();
      this.failedSplats.clear();
      this.currentBackend = backend;

      // Always allocate a fresh <canvas> so WebGL2/WebGPU contexts never collide on the same element
      const canvas = this.recreateSplatCanvas();
      this.adapter = backend === 'playcanvas' ? new PlayCanvasSplatAdapter() : new SparkSplatAdapter();
      await this.adapter.init(canvas, {
        splatBudget: this.quality.getSnapshot().splatBudget,
        maxLoadedSplats: 2,
        onDirty: () => {
          this.dirty = true;
        },
      });
      this.adapter.setMaxSh?.(this.quality.getSnapshot().tier === 'lite' ? 0 : 1);
      const w = this.clientWidth || 1280;
      const h = this.clientHeight || 720;
      const dpr = this.quality.getSnapshot().dpr;
      this.adapter.resize(w, h, dpr);
      this.compositor.resize(w, h, dpr);
    })();

    this.backendReadyPromise = ready;
    await ready;

    if (reloadActive && this.lastFrameState?.activeSplatId) {
      await this.ensureSplatLoaded(this.lastFrameState.activeSplatId);
    }
    this.dirty = true;
  }

  public async loadUrl(url: string): Promise<void> {
    this.sm.transition('Loading');
    this.updateStatusBadge('Lade Tour…', false);
    this.provider?.dispose();
    this.provider = await createAssetProviderFromUrl(url);
    const manifest = await this.provider.getManifest();
    await this.loadManifest(manifest, (path) => this.provider!.getAssetUrl(path));
  }

  public async loadFile(file: File): Promise<void> {
    this.sm.transition('Loading');
    this.updateStatusBadge(`Öffne ${file.name}…`, false);
    this.provider?.dispose();
    this.provider = new SingleFileSpvProvider(file);
    const manifest = await this.provider.getManifest();
    await this.loadManifest(manifest, (path) => this.provider!.getAssetUrl(path));
  }

  public async loadManifest(manifest: SpvManifest, resolver?: AssetUrlResolver): Promise<void> {
    this.manifest = JSON.parse(JSON.stringify(manifest)) as SpvManifest;
    this.urlResolver = resolver ?? ((p) => p);
    this.loadedSplats.clear();
    this.loadingSplats.clear();
    this.failedSplats.clear();
    this.activeVideoAssetId = null;
    this.activeImageAssetId = null;
    this.activeFallbackSrc = null;
    this.activeVariantSplatId = null;
    this.selectedVariant = 'default';
    this.selectedHotspot = null;
    this.hotspotCardEl.style.display = 'none';
    this.pausedAtWaypointZoneId = null;
    this.measurePts = [];
    this.measureSvgEl.innerHTML = '';
    this.playheadUs = 0;

    if (this.manifest.project.branding?.primaryColor) {
      this.style.setProperty('--brand-color', this.manifest.project.branding.primaryColor);
    }

    // Load cover poster if available
    await this.showPosterIfAvailable(this.manifest.assets.posters.cover, 'Lade Medien…');

    // Register audio tracks & prune obsolete ones
    const validAudioIds = new Set(Object.keys(this.manifest.assets.audio));
    this.audio.pruneTracks(validAudioIds);
    for (const [id, aud] of Object.entries(this.manifest.assets.audio)) {
      const url = await this.urlResolver(aud.src);
      this.audio.registerTrack(id, url, aud.category, Boolean(aud.loopRangeUs));
    }

    // Parse any external .vtt subtitle tracks whose cues were not embedded in manifest.json
    for (const sub of Object.values(this.manifest.assets.subtitles ?? {})) {
      if ((!sub.cues || sub.cues.length === 0) && sub.src) {
        try {
          const url = await this.urlResolver(sub.src);
          const res = await fetch(url);
          if (res.ok) {
            sub.cues = parseWebVtt(await res.text());
          }
        } catch {
          // Ignore missing subtitle file
        }
      }
    }

    this.buildTimelineSegmentsUI();
    this.buildChapterStripUI();
    this.applyHashDeepLink();

    // Warm up initial video & splat asset immediately
    const initialState = evaluateTimeline(this.manifest, this.playheadUs);
    this.lastFrameState = initialState;

    if (initialState.activeVideoClip) {
      const vAsset = this.manifest.assets.videos[initialState.activeVideoClip.assetId];
      if (vAsset) {
        const mediaUrl = await this.urlResolver(vAsset.src);
        if (isImageAssetMime(vAsset.mime)) {
          this.activeImageAssetId = vAsset.id;
          this.imageEl.src = mediaUrl;
        } else {
          this.activeVideoAssetId = vAsset.id;
          this.videoEl.src = mediaUrl;
        }
      }
    }
    if (initialState.activeSplatId) {
      await this.ensureSplatLoaded(initialState.activeSplatId);
    } else {
      // Preload first 3DGS segment in background so Match-Cut is warm
      const first3D = this.manifest.timeline.visualTrack.find((c) => c.kind === '3dgs');
      if (first3D) void this.ensureSplatLoaded(first3D.assetId);
    }

    this.posterEl.style.display = 'none';
    this.sm.transition('Ready');
    this.showCenterPrompt('Klicken für interaktive Raumtour', false);
    this.updateStatusBadge('Bereit', Boolean(initialState.activeSplatClip));
    this.dirty = true;
  }

  private showCenterPrompt(caption: string, isEnded: boolean): void {
    const capEl = this.centerPromptEl.querySelector('.prompt-caption');
    const bigPlay = this.centerPromptEl.querySelector('.big-play') as HTMLElement | null;
    const endedRow = this.centerPromptEl.querySelector('.ended-actions') as HTMLElement | null;
    if (capEl) capEl.textContent = caption;
    if (bigPlay) bigPlay.style.display = isEnded ? 'none' : 'grid';
    if (endedRow) endedRow.style.display = isEnded ? 'flex' : 'none';
    this.centerPromptEl.style.display = 'flex';
  }

  private async showPosterIfAvailable(posterPath: string | undefined, label: string): Promise<void> {
    this.bufferPillEl.textContent = label;
    if (posterPath && this.urlResolver) {
      try {
        const url = await this.urlResolver(posterPath);
        this.posterEl.style.backgroundImage = `url("${url}")`;
      } catch {
        this.posterEl.style.backgroundImage = 'none';
      }
    } else {
      this.posterEl.style.backgroundImage = 'none';
    }
    this.posterEl.style.display = 'flex';
  }

  private async reloadCurrentSplat(): Promise<void> {
    if (this.lastFrameState?.activeSplatId) {
      this.loadedSplats.delete(this.lastFrameState.activeSplatId);
      this.failedSplats.delete(this.lastFrameState.activeSplatId);
      await this.ensureSplatLoaded(this.lastFrameState.activeSplatId);
    }
  }

  private async ensureSplatLoaded(splatId: string): Promise<void> {
    await this.backendReadyPromise;
    if (!this.manifest || !this.urlResolver) return;
    if (this.loadedSplats.has(splatId) && this.adapter.hasLoadedSplat && !this.adapter.hasLoadedSplat(splatId)) {
      this.loadedSplats.delete(splatId);
    }
    if (this.loadedSplats.has(splatId) || this.loadingSplats.has(splatId) || this.failedSplats.has(splatId)) {
      return;
    }
    const asset = this.manifest.assets.splats[splatId];
    if (!asset) return;

    this.loadingSplats.add(splatId);
    try {
      const tier = this.quality.getSnapshot().tier;
      const variantRef =
        this.selectedVariant !== 'default' ? asset.variantSources?.[this.selectedVariant] : undefined;
      const lodRef =
        variantRef ?? (tier === 'high' && asset.lods.high ? asset.lods.high : asset.lods.lite);
      const url = await this.urlResolver(lodRef.src);
      await this.adapter.loadSplat(splatId, url, {
        format: asset.format,
        alignmentMatrix4x4: asset.alignmentMatrix4x4,
        maxSh: tier === 'lite' ? 0 : 1,
      });
      this.loadedSplats.add(splatId);
      this.adapter.setActiveSplat(splatId);
      this.dirty = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('UNSUPPORTED_FORMAT') && this.currentBackend === 'playcanvas') {
        this.showToast(`PlayCanvas unterstützt nur .sog/.ply – wechsle automatisch auf Spark 2.0 WebGL2.`);
        this.loadingSplats.delete(splatId);
        await this.setRendererBackend('spark');
        return;
      }
      this.failedSplats.add(splatId);
      this.showToast(`3D-Szene konnte nicht geladen werden: ${msg}`);
    } finally {
      this.loadingSplats.delete(splatId);
    }
  }

  private buildTimelineSegmentsUI(): void {
    if (!this.manifest) return;
    for (const old of this.timelineBarEl.querySelectorAll('.seg-block, .chapter-tick')) {
      old.remove();
    }
    const dur = Math.max(1, this.manifest.project.durationUs);
    for (const clip of this.manifest.timeline.visualTrack) {
      const div = document.createElement('div');
      div.className = `seg-block ${clip.kind === 'video' ? 'video' : 'splat'}`;
      div.style.left = `${(clip.startUs / dur) * 100}%`;
      div.style.width = `${((clip.endUs - clip.startUs) / dur) * 100}%`;
      this.timelineBarEl.insertBefore(div, this.progressFillEl);
    }
    for (const ch of this.manifest.timeline.chapters) {
      const tick = document.createElement('div');
      tick.className = 'chapter-tick';
      tick.title = ch.title;
      tick.style.left = `${(ch.timeUs / dur) * 100}%`;
      this.timelineBarEl.appendChild(tick);
    }
  }

  private buildChapterStripUI(): void {
    if (!this.manifest) return;
    this.chapterStripEl.innerHTML = '';
    const chapters = [...this.manifest.timeline.chapters].sort((a, b) => a.timeUs - b.timeUs);
    if (chapters.length === 0) {
      this.chapterStripEl.style.display = 'none';
      return;
    }
    this.chapterStripEl.style.display = 'flex';
    for (const ch of chapters) {
      const btn = document.createElement('button');
      btn.className = 'chapter-chip';
      btn.dataset.chapterId = ch.id;
      btn.textContent = `${ch.is3D ? '◆ ' : '▶ '}${ch.title}`;
      btn.onclick = () => {
        this.gotoChapter(ch.id);
        if (!this.sm.isPlaying()) this.play();
      };
      this.chapterStripEl.appendChild(btn);
    }
  }

  private applyHashDeepLink(): void {
    if (!this.manifest || typeof window === 'undefined' || !window.location.hash) return;
    const params = new URLSearchParams(window.location.hash.slice(1));
    const tSec = Number(params.get('t'));
    if (Number.isFinite(tSec) && tSec >= 0) {
      this.playheadUs = Math.min(this.manifest.project.durationUs, Math.round(tSec * 1_000_000));
    }
    const chapter = params.get('chapter');
    if (chapter) this.gotoChapter(chapter);
  }

  public play(): void {
    if (!this.manifest) return;
    this.audio.ensureContext();
    this.centerPromptEl.style.display = 'none';
    this.returnBtnEl.style.display = 'none';
    this.pausedAtWaypointZoneId = null;
    if (this.sm.state === 'Ended') {
      this.playheadUs = 0;
    }
    const st = evaluateTimeline(this.manifest, this.playheadUs);
    this.sm.transition(st.activeSplatClip && !st.activeVideoClip ? 'Guided3D' : 'Playing2D');
    this.playBtnEl.textContent = '⏸';
    this.dirty = true;
  }

  public pause(): void {
    this.sm.transition('Paused');
    if (!this.videoEl.paused) this.videoEl.pause();
    this.playBtnEl.textContent = '▶';
    this.dirty = true;
  }

  public seekUs(timeUs: TimeUs): void {
    if (!this.manifest) return;
    this.playheadUs = Math.max(0, Math.min(this.manifest.project.durationUs, Math.round(timeUs)));
    this.returnAnim = null;
    this.pausedAtWaypointZoneId = null;
    if (this.sm.isFreeRoam()) {
      const st = evaluateTimeline(this.manifest, this.playheadUs);
      this.sm.transition(st.activeSplatClip && !st.activeVideoClip ? 'Guided3D' : 'Playing2D');
      this.returnBtnEl.style.display = 'none';
    }
    this.dirty = true;
  }

  public gotoChapter(chapterId: string): void {
    const ch = this.manifest?.timeline.chapters.find((c) => c.id === chapterId);
    if (ch) {
      this.seekUs(ch.timeUs);
      this.dispatchEvent(new CustomEvent('chapterchange', { detail: { id: ch.id } }));
    }
  }

  private enterFreeRoam(): void {
    if (!this.manifest || !this.lastFrameState?.activeSplatClip) return;
    if (this.sm.state === 'FreeRoam3D') {
      this.inactivityUs = 0;
      this.dirty = true;
      return;
    }
    this.wasPausedBeforeFreeRoam =
      this.sm.state === 'Paused' || this.sm.state === 'Ready' || this.sm.state === 'Ended';
    this.enteredFreeRoamAtMs = performance.now();

    if (this.lastFrameState.cameraPose) {
      this.inputCtrl?.syncFromPose(
        this.lastFrameState.cameraPose.pos,
        this.lastFrameState.cameraPose.rotQuat,
        this.lastFrameState.cameraPose.fovVerticalDeg,
      );
    }
    this.returnAnim = null;
    this.inactivityUs = 0;
    this.centerPromptEl.style.display = 'none';
    this.sm.transition('FreeRoam3D');
    this.coachEl.style.display = 'none';
    this.returnBtnEl.style.display = 'block';
    this.updateStatusBadge(
      this.wasPausedBeforeFreeRoam ? 'Freie Erkundung (Pausiert)' : 'Freie Erkundung',
      true,
    );
    this.dispatchEvent(new CustomEvent('modechange', { detail: { mode: 'free' } }));
    this.dirty = true;
  }

  public returnToTour(): void {
    if (!this.manifest || !this.sm.isFreeRoam()) return;

    // Sentence-boundary rewind when returning after > 2s in Free Mode during active speech
    const freeDurationMs = performance.now() - this.enteredFreeRoamAtMs;
    const clockBehavior = this.lastFrameState?.activeZone?.clockBehavior ?? 'pause';
    if (!this.wasPausedBeforeFreeRoam && clockBehavior === 'pause' && freeDurationMs > 2000) {
      const speechState = this.lastFrameState?.activeAudio.find((a) => a.category === 'speech');
      if (speechState) {
        const asset = this.manifest.assets.audio[speechState.clip.assetId];
        const rewoundMediaUs = findPreviousSentenceBoundaryUs(
          asset?.sentenceBoundariesUs,
          speechState.mediaTimeUs,
          1_500_000,
        );
        const deltaBack = Math.max(0, speechState.mediaTimeUs - rewoundMediaUs);
        const segStart = this.lastFrameState?.activeSplatClip?.startUs ?? 0;
        this.playheadUs = Math.max(segStart, this.playheadUs - deltaBack);
      }
    }

    const st = evaluateTimeline(this.manifest, this.playheadUs);
    if (!st.cameraPose || !this.inputCtrl) {
      this.sm.transition(this.wasPausedBeforeFreeRoam ? 'Paused' : 'Guided3D');
      return;
    }
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const areaId = st.activeZone?.walkableAreaId;
    const area =
      this.manifest.spatialInteraction.walkableAreas.find((w) => w.id === areaId) ??
      this.manifest.spatialInteraction.walkableAreas[0];

    const curPose = this.inputCtrl.getCameraPose();
    const plan = reducedMotion
      ? { mode: 'fade' as const, points: [curPose.pos, st.cameraPose.pos], durationUs: 500_000 }
      : planReturnPath(curPose.pos, st.cameraPose.pos, area);

    this.returnAnim = {
      plan,
      fromRot: curPose.rotQuat,
      toRot: st.cameraPose.rotQuat,
      fromFov: curPose.fovVerticalDeg,
      toFov: st.cameraPose.fovVerticalDeg,
      elapsedUs: 0,
      returnToPaused: this.wasPausedBeforeFreeRoam,
    };
    this.returnBtnEl.style.display = 'none';
    this.sm.transition('ReturningToPath');
    this.dirty = true;
  }

  private handleAttempt2DDrag(): void {
    if (!this.manifest) return;
    const next3D = this.manifest.timeline.visualTrack.find(
      (c) => c.kind === '3dgs' && c.startUs > this.playheadUs,
    );
    if (!next3D) return;
    const remSec = Math.max(1, Math.ceil(usToSec(next3D.startUs - this.playheadUs)));
    this.showToast(
      `Interaktive 3D-Ansicht startet in ${remSec} Sek.`,
      'Jetzt direkt in 3D springen',
      () => {
        this.seekUs(next3D.startUs + (next3D.cameraPath ? 900_000 : 0));
        this.play();
      },
    );
  }

  private handleMeasureTap(nx: number, ny: number): void {
    const hit = this.adapter.raycastScreen(nx, ny) ?? this.adapter.raycastGroundFallback?.(nx, ny, 0) ?? null;
    if (!hit) {
      this.showToast('Kein 3D-Splat-Punkt getroffen – bitte näher auf eine Oberfläche klicken.');
      return;
    }
    if (this.measurePts.length >= 2) {
      this.measurePts = [];
    }
    this.measurePts.push(hit);
    if (this.measurePts.length === 1) {
      this.showToast('Startpunkt gesetzt – jetzt zweiten Punkt im Raum anklicken.');
    } else {
      const dist = vec3Dist(this.measurePts[0], this.measurePts[1]);
      this.showToast(`Ca.-Maß (Orientierungswert ±3–8 cm): ${dist.toFixed(2)} m`);
    }
    this.dirty = true;
  }

  private handleMinimapClick(e: MouseEvent): void {
    if (!this.manifest || !this.lastFrameState?.activeSplatId) return;
    const splat = this.manifest.assets.splats[this.lastFrameState.activeSplatId];
    const rect = splat?.minimapWorldRect ?? { minX: -6, minZ: -6, maxX: 6, maxZ: 6 };
    const box = this.minimapCanvas.getBoundingClientRect();
    const u = (e.clientX - box.left) / Math.max(1, box.width);
    const v = (e.clientY - box.top) / Math.max(1, box.height);
    const worldX = rect.minX + u * (rect.maxX - rect.minX);
    const worldZ = rect.minZ + v * (rect.maxZ - rect.minZ);

    this.enterFreeRoam();
    const cur = this.inputCtrl?.getCameraPose();
    const areaId = this.lastFrameState.activeZone?.walkableAreaId;
    const area =
      this.manifest.spatialInteraction.walkableAreas.find((w) => w.id === areaId) ??
      this.manifest.spatialInteraction.walkableAreas[0];

    if (cur) {
      const safePos = resolveSlidingCollision(
        cur.pos,
        [worldX, area?.defaultEyeHeightM ?? cur.pos[1], worldZ],
        area,
      );
      this.inputCtrl?.setTargetPosition(safePos);
      this.dirty = true;
    }
  }

  private showToast(msg: string, btnLabel?: string, onClick?: () => void): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    const msgEl = this.toastEl.querySelector('.toast-msg')!;
    const btnEl = this.toastEl.querySelector('.toast-btn') as HTMLButtonElement;
    msgEl.textContent = msg;
    if (btnLabel && onClick) {
      btnEl.textContent = btnLabel;
      btnEl.style.display = 'inline-block';
      btnEl.onclick = () => {
        this.toastEl.style.display = 'none';
        onClick();
      };
    } else {
      btnEl.style.display = 'none';
    }
    this.toastEl.style.display = 'flex';
    this.toastTimer = window.setTimeout(() => {
      this.toastTimer = null;
      this.toastEl.style.display = 'none';
    }, 5000);
  }

  private toggleFullscreen(): void {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else if (this.classList.contains('pseudo-fullscreen')) {
      this.classList.remove('pseudo-fullscreen');
    } else if (this.requestFullscreen) {
      this.requestFullscreen().catch(() => {
        this.classList.toggle('pseudo-fullscreen');
      });
    } else {
      this.classList.toggle('pseudo-fullscreen');
    }
  }

  private updateStatusBadge(text: string, is3D: boolean): void {
    this.badgeEl.classList.toggle('is-3d', is3D);
    const span = this.badgeEl.querySelector('.badge-text');
    if (span) span.textContent = text;
  }

  private tick(nowMs: number): void {
    const dtMs = this.lastRafMs === 0 ? 16 : Math.min(100, nowMs - this.lastRafMs);
    this.lastRafMs = nowMs;
    const dtUs = Math.round(dtMs * 1000);

    if (!this.manifest) return;

    let state = this.sm.state;
    const previewFrame = evaluateTimeline(this.manifest, this.playheadUs, {
      language: this.getAttribute('lang') ?? this.manifest.project.defaultLanguage,
      isFreeMode: state === 'FreeRoam3D',
    });

    // Sync active navigation mode from InteractionZone
    if (previewFrame.activeZone?.navigationMode) {
      this.currentNavMode = previewFrame.activeZone.navigationMode;
    } else {
      this.currentNavMode = 'walk';
    }

    const clockBehavior = previewFrame.activeZone?.clockBehavior ?? 'pause';
    const shouldAdvanceClock =
      state === 'Playing2D' ||
      state === 'Blending2Dto3D' ||
      state === 'Guided3D' ||
      (state === 'FreeRoam3D' && !this.wasPausedBeforeFreeRoam && clockBehavior === 'continue');

    // Buffering gate: pause clock with poster fallback if entering a 3DGS segment whose splat is still loading
    const needsSplatNow =
      Boolean(previewFrame.activeSplatId) &&
      previewFrame.splatWeight > 0.01 &&
      !this.loadedSplats.has(previewFrame.activeSplatId!) &&
      !this.failedSplats.has(previewFrame.activeSplatId!) &&
      this.quality.getSnapshot().tier !== 'fallback-video';

    if (needsSplatNow && (shouldAdvanceClock || state === 'Buffering')) {
      if (state !== 'Buffering') {
        this.sm.transition('Buffering');
        state = 'Buffering';
        const posterRef = previewFrame.activeSplatClip?.posterRef;
        const posterPath = posterRef
          ? this.manifest.assets.posters[posterRef]
          : this.manifest.assets.posters.cover;
        void this.showPosterIfAvailable(posterPath, 'Lade 3D-Szene…');
        this.updateStatusBadge('Puffert 3D…', true);
      }
      void this.ensureSplatLoaded(previewFrame.activeSplatId!);
      return;
    } else if (state === 'Buffering') {
      this.posterEl.style.display = 'none';
      this.sm.transition(previewFrame.activeVideoClip ? 'Blending2Dto3D' : 'Guided3D');
      state = this.sm.state;
      this.dirty = true;
    }

    if (shouldAdvanceClock) {
      const nextPlayhead = this.playheadUs + dtUs;

      // Waypoint behavior: pause cleanly at the end of a `waypoint` interaction zone
      if (
        previewFrame.activeZone?.clockBehavior === 'waypoint' &&
        this.pausedAtWaypointZoneId !== previewFrame.activeZone.id &&
        nextPlayhead >= previewFrame.activeZone.endUs
      ) {
        this.playheadUs = previewFrame.activeZone.endUs;
        this.pausedAtWaypointZoneId = previewFrame.activeZone.id;
        this.pause();
        this.showToast('Haltepunkt erreicht – frei erkunden oder auf ▶ Weiter klicken.', '▶ Weiter', () => this.play());
      } else if (nextPlayhead >= this.manifest.project.durationUs) {
        this.playheadUs = this.manifest.project.durationUs;
        this.sm.transition('Ended');
        this.playBtnEl.textContent = '▶';
        this.showCenterPrompt('Tour beendet – Raum frei erkunden oder neu starten', true);
      } else {
        this.playheadUs = nextPlayhead;
      }
      this.dirty = true;
    }

    state = this.sm.state;
    const isPlayingTimeline =
      state === 'Playing2D' || state === 'Blending2Dto3D' || state === 'Guided3D';

    const frame = evaluateTimeline(this.manifest, this.playheadUs, {
      language: this.getAttribute('lang') ?? this.manifest.project.defaultLanguage,
      isFreeMode: state === 'FreeRoam3D',
    });
    this.lastFrameState = frame;

    if (frame.activeChapter && frame.activeChapter.id !== this.lastChapterId) {
      this.lastChapterId = frame.activeChapter.id;
      this.dispatchEvent(new CustomEvent('chapterchange', { detail: { id: frame.activeChapter.id } }));
      for (const chip of this.chapterStripEl.querySelectorAll('.chapter-chip')) {
        chip.classList.toggle('active', (chip as HTMLElement).dataset.chapterId === frame.activeChapter.id);
      }
    }

    // Preload next 3DGS segment while playing (Active + Prefetch-1)
    const upcoming3D = this.manifest.timeline.visualTrack.find(
      (c) => c.kind === '3dgs' && c.startUs >= this.playheadUs && c.startUs - this.playheadUs < 15_000_000,
    );
    if (upcoming3D) void this.ensureSplatLoaded(upcoming3D.assetId);
    if (frame.activeSplatId) void this.ensureSplatLoaded(frame.activeSplatId);

    // Sync 2D video / still image element
    const activeVidAsset = frame.activeVideoClip
      ? this.manifest.assets.videos[frame.activeVideoClip.assetId]
      : undefined;
    const isActiveImage = isImageAssetMime(activeVidAsset?.mime);
    if (frame.activeVideoClip && activeVidAsset) {
      if (isActiveImage) {
        if (!this.videoEl.paused) this.videoEl.pause();
        if (this.activeImageAssetId !== activeVidAsset.id && this.urlResolver) {
          this.activeImageAssetId = activeVidAsset.id;
          void Promise.resolve(this.urlResolver(activeVidAsset.src)).then((url) => {
            this.imageEl.src = url;
            this.dirty = true;
          });
        }
      } else {
        if (this.activeVideoAssetId !== activeVidAsset.id && this.urlResolver) {
          this.activeVideoAssetId = activeVidAsset.id;
          void Promise.resolve(this.urlResolver(activeVidAsset.src)).then((url) => {
            this.videoEl.src = url;
            this.dirty = true;
          });
        }
        const targetSec = usToSec(frame.activeVideoTimeUs);
        if (Math.abs(this.videoEl.currentTime - targetSec) > 0.22 && this.videoEl.readyState >= 1) {
          this.videoEl.currentTime = targetSec;
        }
        if (isPlayingTimeline && this.videoEl.paused && this.videoEl.readyState >= 2) {
          void this.videoEl.play().catch(() => undefined);
        } else if (!isPlayingTimeline && !this.videoEl.paused) {
          this.videoEl.pause();
        }
      }
    } else if (!this.videoEl.paused) {
      this.videoEl.pause();
    }

    // Sync dual audio mixer
    const effectiveClock = frame.activeZone?.clockBehavior ?? 'pause';
    this.audio.syncFrame(
      frame.activeAudio,
      shouldAdvanceClock || state === 'ReturningToPath',
      state === 'FreeRoam3D',
      effectiveClock,
    );

    // Lifecycle transitions during guided playback
    if (isPlayingTimeline) {
      if (frame.activeTransition && frame.activeSplatClip && frame.activeVideoClip) {
        this.sm.transition('Blending2Dto3D');
        this.updateStatusBadge('Übergang 2D → 3D', true);
      } else if (frame.activeSplatClip && !frame.activeVideoClip) {
        this.sm.transition('Guided3D');
        this.updateStatusBadge('✦ 3D Interaktiv – Ziehen zum Umsehen', true);
        if (!this.coachShown && this.getAttribute('free-mode') !== 'off') {
          this.coachShown = true;
          this.coachEl.style.display = 'block';
          window.setTimeout(() => {
            this.coachEl.style.display = 'none';
          }, 5000);
        }
      } else {
        this.sm.transition('Playing2D');
        this.updateStatusBadge('▶ Video-Tour', false);
      }
    }

    let renderPose = frame.cameraPose;
    let overrideWeight = frame.splatWeight;
    let fadeBlack = frame.fadeBlackWeight;

    if (state === 'FreeRoam3D' && this.inputCtrl) {
      const moved = this.inputCtrl.step(dtMs / 1000);
      if (moved) {
        this.inactivityUs = 0;
        this.dirty = true;
      } else {
        this.inactivityUs += dtUs;
      }
      const autoRet = frame.activeZone?.autoReturnAfterInactivityUs ?? 0;
      if (!this.wasPausedBeforeFreeRoam && autoRet > 0 && this.inactivityUs > autoRet) {
        this.returnToTour();
      }
      const p = this.inputCtrl.getCameraPose();
      renderPose = { ...p, focalMm: 24, sensorWidthMm: 36 };
      overrideWeight = 1;
    } else if (state === 'ReturningToPath' && this.returnAnim) {
      this.returnAnim.elapsedUs += dtUs;
      const frac = Math.min(1, this.returnAnim.elapsedUs / Math.max(1, this.returnAnim.plan.durationUs));
      const eased = smoothstep(frac);
      const pts = this.returnAnim.plan.points;

      if (this.returnAnim.plan.mode === 'fade') {
        // Clean 0.5s fade-through-black teleport (never clips through walls!)
        fadeBlack = Math.max(fadeBlack, frac < 0.5 ? smoothstep(frac * 2) : smoothstep((1 - frac) * 2));
        const snappedPos = frac < 0.5 ? pts[0] : pts[pts.length - 1];
        const snappedRot = frac < 0.5 ? this.returnAnim.fromRot : this.returnAnim.toRot;
        const snappedFov = frac < 0.5 ? this.returnAnim.fromFov : this.returnAnim.toFov;
        renderPose = { pos: snappedPos, rotQuat: snappedRot, fovVerticalDeg: snappedFov, focalMm: 24, sensorWidthMm: 36 };
      } else {
        const segPos =
          pts.length <= 2
            ? vec3Lerp(pts[0], pts[pts.length - 1], eased)
            : (() => {
                const scaled = eased * (pts.length - 1);
                const idx = Math.min(pts.length - 2, Math.floor(scaled));
                return vec3Lerp(pts[idx], pts[idx + 1], scaled - idx);
              })();
        const rot = quatSlerp(this.returnAnim.fromRot, this.returnAnim.toRot, eased);
        const fov = this.returnAnim.fromFov + (this.returnAnim.toFov - this.returnAnim.fromFov) * eased;
        renderPose = { pos: segPos, rotQuat: rot, fovVerticalDeg: fov, focalMm: 24, sensorWidthMm: 36 };
      }

      overrideWeight = 1;
      this.dirty = true;
      if (frac >= 1) {
        const backToPause = this.returnAnim.returnToPaused;
        this.returnAnim = null;
        if (backToPause) {
          this.sm.transition('Paused');
          this.playBtnEl.textContent = '▶';
          this.updateStatusBadge('Pausiert', true);
        } else {
          this.sm.transition('Guided3D');
          this.playBtnEl.textContent = '⏸';
        }
        this.dispatchEvent(new CustomEvent('modechange', { detail: { mode: 'guided' } }));
      }
    }

    // Fallback-Video mode check
    const fallbackSrc = frame.activeSplatClip
      ? this.manifest.assets.fallbackVideos[frame.activeSplatClip.id]
      : undefined;
    const useFallbackVideo =
      this.quality.getSnapshot().tier === 'fallback-video' && Boolean(fallbackSrc);

    if (useFallbackVideo && fallbackSrc && frame.activeSplatClip && this.urlResolver) {
      if (this.activeFallbackSrc !== fallbackSrc) {
        this.activeFallbackSrc = fallbackSrc;
        void Promise.resolve(this.urlResolver(fallbackSrc)).then((url) => {
          this.fallbackVideoEl.src = url;
          this.dirty = true;
        });
      }
      const fbSec = usToSec(Math.max(0, this.playheadUs - frame.activeSplatClip.startUs));
      if (Math.abs(this.fallbackVideoEl.currentTime - fbSec) > 0.25 && this.fallbackVideoEl.readyState >= 1) {
        this.fallbackVideoEl.currentTime = fbSec;
      }
      if (isPlayingTimeline && this.fallbackVideoEl.paused && this.fallbackVideoEl.readyState >= 2) {
        void this.fallbackVideoEl.play().catch(() => undefined);
      } else if (!isPlayingTimeline && !this.fallbackVideoEl.paused) {
        this.fallbackVideoEl.pause();
      }
    } else if (!this.fallbackVideoEl.paused) {
      this.fallbackVideoEl.pause();
    }

    // True 0-FPS Render-on-Demand when idle/paused
    const shouldRender = this.dirty || shouldAdvanceClock || state === 'ReturningToPath';
    this.quality.setIdlePaused(!shouldRender);

    if (shouldRender) {
      this.dirty = false;
      this.quality.recordFrame(nowMs);
      if (nowMs - this.lastQualityLabelUpdateMs > 400) {
        this.lastQualityLabelUpdateMs = nowMs;
        this.updateQualityBadgeText(this.quality.getSnapshot());
      }

      const w = this.clientWidth || 1280;
      const h = this.clientHeight || 720;
      const aspect = Math.max(0.1, w / Math.max(1, h));

      if (frame.activeSplatId && renderPose && !useFallbackVideo) {
        this.adapter.setActiveSplat(frame.activeSplatId);
        this.adapter.setColorMatch(frame.colorMatch);
        this.adapter.setCamera(renderPose, aspect);
        this.adapter.setTransitionEffect?.(
          state === 'FreeRoam3D' ? 'dissolve' : frame.transitionEffect,
          state === 'FreeRoam3D' ? 1 : frame.transitionProgress,
          renderPose.pos,
        );
        this.adapter.render();
      }

      const isPortrait = h > w;
      this.compositor.render({
        videoElement: useFallbackVideo
          ? this.fallbackVideoEl
          : frame.activeVideoClip
            ? (isActiveImage ? this.imageEl : this.videoEl)
            : null,
        splatCanvas: this.splatCanvas,
        splatWeight: useFallbackVideo ? 0 : overrideWeight,
        transitionEffect: useFallbackVideo || state === 'FreeRoam3D' ? 'dissolve' : frame.transitionEffect,
        transitionProgress: useFallbackVideo || state === 'FreeRoam3D' ? 1 : frame.transitionProgress,
        fadeBlack,
        k1Undistort: frame.activeVideoClip?.k1Undistort ?? 0,
        frameOpenProgress: frame.frameOpenProgress,
        isPortraitViewport: isPortrait,
      });

      this.updateUiOverlays(frame, renderPose, aspect);
    }
  }

  private updateUiOverlays(
    frame: FrameState,
    pose: { pos: Vec3; rotQuat: Quat; fovVerticalDeg: number } | null,
    aspect: number,
  ): void {
    if (!this.manifest) return;
    const pct = (this.playheadUs / Math.max(1, this.manifest.project.durationUs)) * 100;
    this.progressFillEl.style.width = `${pct.toFixed(2)}%`;
    this.timeLabelEl.textContent = `${formatDurationShort(this.playheadUs)} / ${formatDurationShort(this.manifest.project.durationUs)}`;

    // Variants dropdown
    const splatAsset = frame.activeSplatId ? this.manifest.assets.splats[frame.activeSplatId] : null;
    if (splatAsset && splatAsset.variants.length > 1) {
      if (this.activeVariantSplatId !== splatAsset.id) {
        this.activeVariantSplatId = splatAsset.id;
        this.variantSelectEl.innerHTML = splatAsset.variants
          .map((v) => `<option value="${v}">${v}</option>`)
          .join('');
        this.variantSelectEl.value = this.selectedVariant;
      }
      this.variantSelectEl.style.display = 'inline-block';
    } else {
      this.variantSelectEl.style.display = 'none';
    }

    // V2 Overlay cards
    const ovSig = frame.activeOverlays.map((o) => `${o.id}:${o.title}:${o.subtitle ?? ''}`).join('|');
    if (ovSig !== this.lastOverlaySignature) {
      this.lastOverlaySignature = ovSig;
      this.overlayCardsEl.innerHTML = '';
      for (const ov of frame.activeOverlays) {
        const card = document.createElement('div');
        card.className = `overlay-card ${ov.position ?? 'bottom-left'}`;
        const strong = document.createElement('strong');
        strong.textContent = ov.title;
        card.appendChild(strong);
        if (ov.subtitle) {
          const span = document.createElement('span');
          span.textContent = ov.subtitle;
          card.appendChild(span);
        }
        this.overlayCardsEl.appendChild(card);
      }
    }

    // Subtitles
    if (this.subtitlesEnabled && frame.activeSubtitles.length > 0) {
      this.subtitleEl.textContent = frame.activeSubtitles.map((c) => c.text).join(' ');
      this.subtitleEl.style.display = 'block';
    } else {
      this.subtitleEl.style.display = 'none';
    }

    // 3D-Projected Hotspot Pins (stable DOM nodes updated in-place without thrashing!)
    const activeHsIds = new Set(frame.activeHotspots.map((h) => h.id));
    for (const [id, el] of [...this.hotspotPinEls.entries()]) {
      if (!activeHsIds.has(id)) {
        el.remove();
        this.hotspotPinEls.delete(id);
      }
    }
    if (pose && frame.splatWeight > 0.45) {
      for (const hs of frame.activeHotspots) {
        let btn = this.hotspotPinEls.get(hs.id);
        if (!btn) {
          btn = document.createElement('button');
          btn.className = 'hs-pin';
          btn.textContent = `ⓘ ${hs.title}`;
          btn.onclick = (e) => {
            e.stopPropagation();
            this.selectedHotspot = hs;
            this.renderHotspotCard();
            this.dispatchEvent(new CustomEvent('hotspotclick', { detail: { id: hs.id } }));
          };
          this.hotspotLayerEl.appendChild(btn);
          this.hotspotPinEls.set(hs.id, btn);
        }
        const proj = projectWorldToScreen(hs.position, pose.pos, pose.rotQuat, pose.fovVerticalDeg, aspect);
        if (proj.visible) {
          btn.style.display = 'inline-flex';
          btn.style.left = `${(proj.x * 100).toFixed(2)}%`;
          btn.style.top = `${(proj.y * 100).toFixed(2)}%`;
        } else {
          btn.style.display = 'none';
        }
      }
    } else {
      for (const el of this.hotspotPinEls.values()) {
        el.style.display = 'none';
      }
    }

    // 3D-Projected Measure overlay
    this.updateMeasureSvg(pose, aspect);

    // Live Minimap with viewing cone, holes, and optional floorplan
    if (this.minimapOpen && pose) {
      this.drawMinimap(pose.pos, pose.rotQuat, pose.fovVerticalDeg);
    }
  }

  private updateMeasureSvg(
    pose: { pos: Vec3; rotQuat: Quat; fovVerticalDeg: number } | null,
    aspect: number,
  ): void {
    if (!this.measureMode || !pose || this.measurePts.length === 0) {
      if (this.measureSvgEl.childElementCount > 0) this.measureSvgEl.innerHTML = '';
      return;
    }
    const pts2d = this.measurePts
      .map((p) => projectWorldToScreen(p, pose.pos, pose.rotQuat, pose.fovVerticalDeg, aspect))
      .filter((p) => p.visible);

    let html = '';
    if (pts2d.length === 2) {
      const [a, b] = pts2d;
      const dist = vec3Dist(this.measurePts[0], this.measurePts[1]);
      const mx = ((a.x + b.x) * 500).toFixed(1);
      const my = ((a.y + b.y) * 500 - 16).toFixed(1);
      html += `<line x1="${(a.x * 1000).toFixed(1)}" y1="${(a.y * 1000).toFixed(1)}" x2="${(b.x * 1000).toFixed(1)}" y2="${(b.y * 1000).toFixed(1)}" stroke="#facc15" stroke-width="3" stroke-dasharray="10 6" />`;
      html += `<rect x="${Number(mx) - 70}" y="${Number(my) - 18}" width="140" height="26" rx="13" fill="rgba(15,23,42,0.9)" stroke="#facc15" stroke-width="1.5" />`;
      html += `<text x="${mx}" y="${my}" fill="#fef08a" font-size="16" font-weight="700" text-anchor="middle">Ca. ${dist.toFixed(2)} m</text>`;
    }
    for (const p of pts2d) {
      html += `<circle cx="${(p.x * 1000).toFixed(1)}" cy="${(p.y * 1000).toFixed(1)}" r="7" fill="#facc15" stroke="#070a10" stroke-width="2" />`;
    }
    this.measureSvgEl.innerHTML = html;
  }

  private renderHotspotCard(): void {
    const hs = this.selectedHotspot;
    if (!hs) {
      this.hotspotCardEl.style.display = 'none';
      return;
    }
    this.hotspotCardEl.style.display = 'block';
    this.hotspotCardEl.innerHTML = '';

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px';
    const title = document.createElement('h4');
    title.style.margin = '0';
    title.textContent = hs.title;
    const closeBtn = document.createElement('button');
    closeBtn.className = 'icon-btn';
    closeBtn.textContent = '✕';
    closeBtn.onclick = () => {
      this.selectedHotspot = null;
      this.hotspotCardEl.style.display = 'none';
    };
    head.append(title, closeBtn);
    this.hotspotCardEl.appendChild(head);

    const body = document.createElement('p');
    body.textContent = hs.body;
    this.hotspotCardEl.appendChild(body);

    if (hs.facts && hs.facts.length > 0) {
      const ul = document.createElement('ul');
      for (const f of hs.facts) {
        const li = document.createElement('li');
        li.textContent = f;
        ul.appendChild(li);
      }
      this.hotspotCardEl.appendChild(ul);
    }

    if (hs.action) {
      if (hs.action.type === 'gotoChapter' && hs.action.chapterId) {
        const btn = document.createElement('button');
        btn.className = 'cta-link';
        btn.textContent = hs.action.label;
        const cid = hs.action.chapterId;
        btn.onclick = () => {
          this.gotoChapter(cid);
          this.selectedHotspot = null;
          this.hotspotCardEl.style.display = 'none';
        };
        this.hotspotCardEl.appendChild(btn);
      } else if (hs.action.url) {
        const a = document.createElement('a');
        a.className = 'cta-link';
        a.href = hs.action.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = hs.action.label;
        this.hotspotCardEl.appendChild(a);
      }
    }
  }

  private drawMinimap(camPos: Vec3, camRot: Quat, fovDeg: number): void {
    if (!this.manifest) return;
    const ctx = this.minimapCanvas.getContext('2d');
    if (!ctx) return;
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    ctx.clearRect(0, 0, w, h);

    const splat = this.lastFrameState?.activeSplatId
      ? this.manifest.assets.splats[this.lastFrameState.activeSplatId]
      : null;

    // Optional floorplan / minimap background image
    const imgPath = splat?.minimapImage ?? splat?.floorplanImage;
    if (imgPath && this.urlResolver) {
      const cached = this.loadedFloorplans.get(imgPath);
      if (cached && cached.complete && cached.naturalWidth > 0) {
        ctx.save();
        ctx.globalAlpha = 0.55;
        ctx.drawImage(cached, 0, 0, w, h);
        ctx.restore();
      } else if (!cached) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        this.loadedFloorplans.set(imgPath, img);
        void Promise.resolve(this.urlResolver(imgPath)).then((url) => {
          img.onload = () => {
            this.dirty = true;
          };
          img.src = url;
        });
      }
    }

    const rect = splat?.minimapWorldRect ?? { minX: -6, minZ: -6, maxX: 6, maxZ: 6 };
    const toPx = (x: number, z: number): [number, number] => [
      ((x - rect.minX) / Math.max(0.1, rect.maxX - rect.minX)) * w,
      ((z - rect.minZ) / Math.max(0.1, rect.maxZ - rect.minZ)) * h,
    ];

    // Draw walkable area polygon & obstacle holes
    const areaId = this.lastFrameState?.activeZone?.walkableAreaId;
    const area =
      this.manifest.spatialInteraction.walkableAreas.find((wa) => wa.id === areaId) ??
      this.manifest.spatialInteraction.walkableAreas.find((wa) => !splat || wa.splatId === splat.id) ??
      this.manifest.spatialInteraction.walkableAreas[0];

    if (area && area.outerPolygonXZ.length >= 3) {
      ctx.beginPath();
      area.outerPolygonXZ.forEach(([x, z], idx) => {
        const [px, pz] = toPx(x, z);
        if (idx === 0) ctx.moveTo(px, pz);
        else ctx.lineTo(px, pz);
      });
      ctx.closePath();
      ctx.fillStyle = 'rgba(34, 197, 94, 0.18)';
      ctx.fill();
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      for (const hole of area.holesXZ ?? []) {
        if (hole.length < 3) continue;
        ctx.beginPath();
        hole.forEach(([x, z], idx) => {
          const [px, pz] = toPx(x, z);
          if (idx === 0) ctx.moveTo(px, pz);
          else ctx.lineTo(px, pz);
        });
        ctx.closePath();
        ctx.fillStyle = 'rgba(239, 68, 68, 0.35)';
        ctx.fill();
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }

    // Draw guided camera path
    const kfs = this.lastFrameState?.activeSplatClip?.cameraPath?.keyframes ?? [];
    if (kfs.length >= 2) {
      ctx.beginPath();
      kfs.forEach((kf, idx) => {
        const [px, pz] = toPx(kf.pos[0], kf.pos[2]);
        if (idx === 0) ctx.moveTo(px, pz);
        else ctx.lineTo(px, pz);
      });
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.setLineDash([3, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Draw live viewing cone (Blickkegel) + user dot
    const [ux, uz] = toPx(camPos[0], camPos[2]);
    const fwd = rotateVec3ByQuat([0, 0, -1], camRot);
    const angle = Math.atan2(fwd[2], fwd[0]);
    const halfSpread = ((fovDeg * 1.25) * Math.PI) / 360;
    const coneRadius = 32;
    ctx.beginPath();
    ctx.moveTo(ux, uz);
    ctx.arc(ux, uz, coneRadius, angle - halfSpread, angle + halfSpread);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255, 107, 0, 0.28)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 107, 0, 0.7)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(ux, uz, 4.8, 0, Math.PI * 2);
    ctx.fillStyle = '#ff6b00';
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

export function registerSplatStageElement(): void {
  if (typeof customElements !== 'undefined' && !customElements.get('splat-stage')) {
    customElements.define('splat-stage', SplatStagePlayerElement);
  }
}
