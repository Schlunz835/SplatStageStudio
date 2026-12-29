import { usToSec, type ActiveAudioState, type AudioCategory, type ClockBehavior } from '@splatstage/core';

interface AudioTrackHandle {
  assetId: string;
  url: string;
  category: AudioCategory;
  el: HTMLAudioElement;
  gainNode: GainNode | null;
  sourceNode: MediaElementAudioSourceNode | null;
  pauseTimer: number | null;
}

/**
 * Dual-role Web Audio mixer:
 * - Narration (`speech`) fades out cleanly in 150ms when entering Free Mode with `clockBehavior === 'pause'`
 * - Music & Ambient (`music`, `ambient`) continue looping seamlessly with automatic ducking (-12 dB) under speech.
 * - Safe against browser autoplay restrictions and race-free across rapid Free <-> Guided switches.
 */
export class AudioMixerEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private tracks = new Map<string, AudioTrackHandle>();
  private muted = false;
  private volume = 1.0;

  public ensureContext(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => undefined);
      }
      this.wirePendingTracks();
      return;
    }
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    try {
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.volume;
      this.masterGain.connect(this.ctx.destination);
      this.wirePendingTracks();
    } catch {
      // AudioContext unavailable until user gesture
    }
  }

  private wirePendingTracks(): void {
    if (!this.ctx || !this.masterGain) return;
    for (const handle of this.tracks.values()) {
      if (!handle.gainNode) {
        try {
          const gainNode = this.ctx.createGain();
          gainNode.gain.value = 0;
          const sourceNode = this.ctx.createMediaElementSource(handle.el);
          sourceNode.connect(gainNode);
          gainNode.connect(this.masterGain);
          handle.gainNode = gainNode;
          handle.sourceNode = sourceNode;
        } catch {
          // Element already connected or blocked
        }
      }
    }
  }

  public registerTrack(assetId: string, url: string, category: AudioCategory, loop = false): void {
    const existing = this.tracks.get(assetId);
    if (existing) {
      if (existing.url === url && existing.category === category) {
        existing.el.loop = loop || category === 'ambient' || category === 'music';
        return;
      }
      if (existing.pauseTimer !== null) {
        window.clearTimeout(existing.pauseTimer);
      }
      existing.el.pause();
      existing.sourceNode?.disconnect();
      existing.gainNode?.disconnect();
      this.tracks.delete(assetId);
    }

    const el = new Audio(url);
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.loop = loop || category === 'ambient' || category === 'music';

    const handle: AudioTrackHandle = {
      assetId,
      url,
      category,
      el,
      gainNode: null,
      sourceNode: null,
      pauseTimer: null,
    };
    this.tracks.set(assetId, handle);
    this.ensureContext();
  }

  public pruneTracks(validAssetIds: Set<string>): void {
    for (const [id, handle] of [...this.tracks.entries()]) {
      if (!validAssetIds.has(id)) {
        if (handle.pauseTimer !== null) window.clearTimeout(handle.pauseTimer);
        handle.el.pause();
        handle.sourceNode?.disconnect();
        handle.gainNode?.disconnect();
        this.tracks.delete(id);
      }
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(muted ? 0 : this.volume, this.ctx.currentTime, 0.03);
    }
    for (const handle of this.tracks.values()) {
      if (!handle.gainNode) handle.el.muted = muted;
    }
  }

  public setMasterVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.03);
    }
    for (const handle of this.tracks.values()) {
      if (!handle.gainNode) handle.el.volume = this.volume;
    }
  }

  private cancelPauseTimer(handle: AudioTrackHandle): void {
    if (handle.pauseTimer !== null) {
      window.clearTimeout(handle.pauseTimer);
      handle.pauseTimer = null;
    }
  }

  private setHandleGain(handle: AudioTrackHandle, targetGain: number, tau = 0.05): void {
    if (handle.gainNode && this.ctx) {
      handle.gainNode.gain.setTargetAtTime(targetGain, this.ctx.currentTime, tau);
    } else {
      handle.el.volume = Math.max(0, Math.min(1, targetGain * (this.muted ? 0 : this.volume)));
    }
  }

  public syncFrame(
    activeAudio: ActiveAudioState[],
    isPlaying: boolean,
    isFreeMode: boolean,
    clockBehavior: ClockBehavior,
  ): void {
    if (isPlaying || isFreeMode) {
      this.ensureContext();
    }
    const activeMap = new Map(activeAudio.map((a) => [a.clip.assetId, a]));

    for (const [assetId, handle] of this.tracks) {
      const state = activeMap.get(assetId);
      const shouldKeepAliveInFree =
        isFreeMode &&
        clockBehavior === 'pause' &&
        (handle.category === 'music' || handle.category === 'ambient');

      const speechPausedInFree =
        isFreeMode &&
        clockBehavior === 'pause' &&
        (handle.category === 'speech' || handle.category === 'sfx');

      if (speechPausedInFree) {
        // 150ms smooth fade-out for narration during Free-Roam (tracked timer, zero duplicate timers!)
        this.setHandleGain(handle, 0, 0.045);
        if (!handle.el.paused && handle.pauseTimer === null) {
          handle.pauseTimer = window.setTimeout(() => {
            handle.pauseTimer = null;
            if (!handle.el.paused) handle.el.pause();
          }, 150);
        }
        continue;
      }

      if ((!isPlaying && !shouldKeepAliveInFree) || (!state && !shouldKeepAliveInFree)) {
        this.cancelPauseTimer(handle);
        this.setHandleGain(handle, 0, 0.04);
        if (!handle.el.paused) handle.el.pause();
        continue;
      }

      // Active playback (or ambient/music continuing un-ducked in Free Mode)
      this.cancelPauseTimer(handle);
      const targetGain = shouldKeepAliveInFree
        ? Math.max(0.55, state?.linearGain ?? 0.65)
        : state?.linearGain ?? 0;
      this.setHandleGain(handle, targetGain, 0.06);

      if (state && !shouldKeepAliveInFree) {
        const targetSec = usToSec(state.mediaTimeUs);
        const dur = Number.isFinite(handle.el.duration) && handle.el.duration > 0 ? handle.el.duration : Infinity;
        const wrappedTarget = handle.el.loop && Number.isFinite(dur) ? targetSec % dur : targetSec;
        if (Math.abs(handle.el.currentTime - wrappedTarget) > 0.28 && handle.el.readyState >= 1) {
          handle.el.currentTime = wrappedTarget;
        }
      }

      if (handle.el.paused && handle.el.readyState >= 1) {
        void handle.el.play().catch(() => {
          // Ignore autoplay restriction until user gesture
        });
      }
    }
  }

  public dispose(): void {
    for (const handle of this.tracks.values()) {
      this.cancelPauseTimer(handle);
      handle.el.pause();
      handle.sourceNode?.disconnect();
      handle.gainNode?.disconnect();
    }
    this.tracks.clear();
    void this.ctx?.close();
    this.ctx = null;
    this.masterGain = null;
  }
}
