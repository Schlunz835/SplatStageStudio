export type QualityTier = 'lite' | 'high' | 'fallback-video';

export interface QualityProfileSnapshot {
  tier: QualityTier;
  fps: number;
  splatBudget: number;
  dpr: number;
  idlePaused: boolean;
  contextLost: boolean;
}

export interface QualityControllerOptions {
  liteBudgetSplats?: number;
  highBudgetSplats?: number;
  forcedTier?: QualityTier | 'auto';
  onTierChange?: (snapshot: QualityProfileSnapshot) => void;
  onContextLost?: () => void;
  onContextRestored?: () => void;
}

/**
 * Monitors frame times (1s startup benchmark + rolling 30-frame FPS), manages adaptive DPR/budget,
 * enforces 0-FPS render-on-demand when idle, and triggers 720p video fallback on < 16 FPS.
 */
export class AdaptiveQualityController {
  private tier: QualityTier = 'high';
  private dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  private splatBudget: number;
  private liteBudget: number;
  private highBudget: number;

  private frameTimesMs: number[] = [];
  private lastTickMs = 0;
  private lowFpsDurationMs = 0;
  private criticalFpsDurationMs = 0;
  private startupElapsedMs = 0;
  private startupBenchDone = false;
  private idlePaused = false;
  private contextLost = false;

  private opts: QualityControllerOptions;

  constructor(opts: QualityControllerOptions = {}) {
    this.opts = opts;
    this.liteBudget = opts.liteBudgetSplats ?? 210_000;
    this.highBudget = opts.highBudgetSplats ?? 620_000;
    this.splatBudget = this.highBudget;

    if (opts.forcedTier && opts.forcedTier !== 'auto') {
      this.applyTier(opts.forcedTier);
      this.startupBenchDone = true;
    } else if (this.isLikelyMobileDevice()) {
      this.applyTier('lite');
    }
  }

  private isLikelyMobileDevice(): boolean {
    const coarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    return Boolean(coarse || (mem !== undefined && mem <= 4));
  }

  public setForcedTier(tier: QualityTier | 'auto'): void {
    this.opts.forcedTier = tier;
    if (tier !== 'auto') {
      this.applyTier(tier);
      this.startupBenchDone = true;
    } else {
      this.startupBenchDone = false;
      this.startupElapsedMs = 0;
      this.applyTier(this.isLikelyMobileDevice() ? 'lite' : 'high');
    }
  }

  public setIdlePaused(paused: boolean): void {
    if (this.idlePaused === paused) return;
    this.idlePaused = paused;
    if (paused) {
      // Reset frame clock so resuming from idle does not record a giant dt spike
      this.lastTickMs = 0;
    }
    this.emit();
  }

  public attachCanvasContextListeners(canvas: HTMLCanvasElement): () => void {
    const onLost = (e: Event) => {
      e.preventDefault();
      this.contextLost = true;
      this.emit();
      this.opts.onContextLost?.();
    };
    const onRestored = () => {
      this.contextLost = false;
      this.emit();
      this.opts.onContextRestored?.();
    };
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);
    return () => {
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
    };
  }

  public recordFrame(nowMs: number): void {
    if (this.lastTickMs === 0) {
      this.lastTickMs = nowMs;
      return;
    }
    const dt = Math.max(1, nowMs - this.lastTickMs);
    this.lastTickMs = nowMs;
    if (this.idlePaused || this.contextLost || dt > 500) return;

    this.frameTimesMs.push(dt);
    if (this.frameTimesMs.length > 30) this.frameTimesMs.shift();

    const avgDt = this.frameTimesMs.reduce((a, b) => a + b, 0) / this.frameTimesMs.length;
    const fps = 1000 / Math.max(1, avgDt);

    if (this.opts.forcedTier && this.opts.forcedTier !== 'auto') {
      return;
    }

    if (!this.startupBenchDone) {
      this.startupElapsedMs += dt;
      if (this.startupElapsedMs >= 1000) {
        this.startupBenchDone = true;
        if (fps < 28) {
          this.applyTier('lite');
        }
      }
      return;
    }

    if (fps < 16) {
      this.criticalFpsDurationMs += dt;
      if (this.criticalFpsDurationMs > 3000) {
        this.applyTier('fallback-video');
      }
    } else {
      this.criticalFpsDurationMs = Math.max(0, this.criticalFpsDurationMs - dt * 0.5);
    }

    if (fps < 24 && this.tier !== 'fallback-video') {
      this.lowFpsDurationMs += dt;
      if (this.lowFpsDurationMs > 2000) {
        this.lowFpsDurationMs = 0;
        if (this.dpr > 0.8) {
          this.dpr = Number(Math.max(0.75, this.dpr - 0.25).toFixed(2));
          this.emit();
        } else if (this.tier === 'high') {
          this.applyTier('lite');
        }
      }
    } else {
      this.lowFpsDurationMs = 0;
    }
  }

  private applyTier(tier: QualityTier): void {
    this.tier = tier;
    if (tier === 'lite') {
      this.splatBudget = this.liteBudget;
      this.dpr = Math.min(window.devicePixelRatio || 1, 1.0);
    } else if (tier === 'high') {
      this.splatBudget = this.highBudget;
      this.dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    }
    this.emit();
  }

  public getSnapshot(): QualityProfileSnapshot {
    const avgDt =
      this.frameTimesMs.length > 0
        ? this.frameTimesMs.reduce((a, b) => a + b, 0) / this.frameTimesMs.length
        : 16.6;
    return {
      tier: this.tier,
      fps: this.idlePaused ? 0 : Math.round(1000 / Math.max(1, avgDt)),
      splatBudget: this.splatBudget,
      dpr: this.dpr,
      idlePaused: this.idlePaused,
      contextLost: this.contextLost,
    };
  }

  private emit(): void {
    this.opts.onTierChange?.(this.getSnapshot());
  }
}
