import type { ColorMatch, Mat4Tuple, Quat, SplatTransitionEffect, Vec3 } from '@splatstage/core';

export interface SplatLoadOptions {
  format?: 'sog' | 'spz' | 'ply' | 'splat' | 'ksplat' | 'rad';
  alignmentMatrix4x4?: Mat4Tuple;
  maxSh?: 0 | 1 | 2 | 3;
  onProgress?: (fraction: number) => void;
}

export interface DebugMarker3D {
  pos: Vec3;
  color: string;
  connectToPrev?: boolean;
}

export interface SplatBounds {
  min: Vec3;
  max: Vec3;
  center: Vec3;
  radius: number;
}

export interface CameraPoseInput {
  pos: Vec3;
  rotQuat: Quat;
  fovVerticalDeg: number;
  nearClip?: number;
  farClip?: number;
}

export interface RendererStats {
  backendName: 'spark-webgl2' | 'playcanvas-webgpu' | 'playcanvas-webgl2';
  activeSplatId: string | null;
  loadedSplatCount: number;
  splatBudget: number;
  width: number;
  height: number;
}

export interface SplatRendererAdapter {
  readonly backendName: RendererStats['backendName'];
  init(
    canvas: HTMLCanvasElement,
    options?: { splatBudget?: number; maxLoadedSplats?: number; onDirty?: () => void },
  ): Promise<void>;
  loadSplat(id: string, source: string | Uint8Array | Blob, options?: SplatLoadOptions): Promise<void>;
  unloadSplat(id: string): void;
  setActiveSplat(id: string | null): void;
  setVisibleSplats?(ids: string[]): void;
  setAlignmentMatrix(id: string, mat4: Mat4Tuple): void;
  setCamera(pose: CameraPoseInput, aspect: number): void;
  setTopDownOrtho(enabled: boolean, centerXZ: [number, number], halfExtentM: number, maxSliceY: number): void;
  setHeightSlice(enabled: boolean, maxY: number): void;
  setColorMatch(colorMatch: ColorMatch): void;
  setDensityHeatmap(enabled: boolean): void;
  setTransitionEffect?(effect: SplatTransitionEffect, progress: number, cameraPos?: Vec3): void;
  setShowHelpers?(visible: boolean): void;
  setMarkers?(markers: DebugMarker3D[]): void;
  setSplatBudget(maxSplats: number): void;
  setMaxSh?(shDegree: 0 | 1 | 2 | 3): void;
  hasLoadedSplat?(id: string): boolean;
  getSplatCount?(id: string): number;
  getSplatBounds?(id: string): SplatBounds | null;
  raycastScreen(ndcX: number, ndcY: number): Vec3 | null;
  raycastGroundFallback?(ndcX: number, ndcY: number, groundY?: number): Vec3 | null;
  raycastSplat?(id: string, ndcX: number, ndcY: number): Vec3 | null;
  resize(width: number, height: number, dpr?: number): void;
  render(): void;
  getStats(): RendererStats;
  dispose(): void;
}
