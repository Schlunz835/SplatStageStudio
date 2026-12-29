import type { ColorMatch, Mat4Tuple, Vec3 } from '@splatstage/core';
import type {
  CameraPoseInput,
  RendererStats,
  SplatLoadOptions,
  SplatRendererAdapter,
} from './adapter.js';

/**
 * PlayCanvas Engine Adapter (WebGPU with automatic WebGL2 fallback) implementing
 * the shared `SplatRendererAdapter` contract for Phase-0 PoC benchmarking & runtime switching.
 */
export class PlayCanvasSplatAdapter implements SplatRendererAdapter {
  public backendName: RendererStats['backendName'] = 'playcanvas-webgl2';

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private pc: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private app: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private cameraEntity: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private entities = new Map<string, { entity: any; asset: any; objectUrl?: string }>();
  private activeSplatId: string | null = null;
  private splatBudget = 620_000;
  private width = 1280;
  private height = 720;
  private onDirtyCb?: () => void;

  public async init(
    canvas: HTMLCanvasElement,
    options?: { splatBudget?: number; maxLoadedSplats?: number; onDirty?: () => void },
  ): Promise<void> {
    this.splatBudget = options?.splatBudget ?? this.splatBudget;
    this.onDirtyCb = options?.onDirty;
    this.width = canvas.clientWidth || canvas.width || 1280;
    this.height = canvas.clientHeight || canvas.height || 720;

    const pc = await import('playcanvas');
    this.pc = pc;

    const device = await pc.createGraphicsDevice(canvas, {
      deviceTypes: [pc.DEVICETYPE_WEBGPU, pc.DEVICETYPE_WEBGL2],
      antialias: false,
      powerPreference: 'high-performance',
    });
    this.backendName = device.isWebGPU ? 'playcanvas-webgpu' : 'playcanvas-webgl2';

    const app = new pc.Application(canvas, { graphicsDevice: device });
    app.start();
    app.autoRender = false;

    const cam = new pc.Entity('Camera');
    cam.addComponent('camera', {
      clearColor: new pc.Color(0.027, 0.039, 0.063, 1),
      fov: 45,
      nearClip: 0.05,
      farClip: 500,
    });
    app.root.addChild(cam);

    this.app = app;
    this.cameraEntity = cam;
  }

  public async loadSplat(
    id: string,
    source: string | Uint8Array | Blob,
    options?: SplatLoadOptions,
  ): Promise<void> {
    if (!this.app || !this.pc) throw new Error('PlayCanvasSplatAdapter nicht initialisiert.');
    if (this.entities.has(id)) {
      this.unloadSplat(id);
    }

    let url: string;
    let objectUrl: string | undefined;
    if (typeof source === 'string') {
      url = source;
    } else if (source instanceof Blob) {
      objectUrl = URL.createObjectURL(source);
      url = objectUrl;
    } else {
      const copy = new Uint8Array(source.byteLength);
      copy.set(source);
      objectUrl = URL.createObjectURL(new Blob([copy.buffer]));
      url = objectUrl;
    }

    if (options?.format && options.format !== 'sog' && options.format !== 'ply') {
      throw new Error(
        `UNSUPPORTED_FORMAT: PlayCanvas unterstützt nativ .sog und .ply (nicht .${options.format}).`,
      );
    }

    const filename = options?.format === 'sog' ? `${id}.sog` : `${id}.ply`;

    const asset = new this.pc.Asset(id, 'gsplat', { url, filename });
    this.app.assets.add(asset);

    await new Promise<void>((resolve, reject) => {
      asset.once('load', () => resolve());
      asset.once('error', (err: unknown) => reject(new Error(String(err))));
      this.app.assets.load(asset);
    });
    options?.onProgress?.(1);

    const entity = new this.pc.Entity(`splat_${id}`);
    entity.addComponent('gsplat', { asset });
    entity.enabled = this.activeSplatId === null || this.activeSplatId === id;
    this.app.root.addChild(entity);

    this.entities.set(id, { entity, asset, objectUrl });
    if (options?.alignmentMatrix4x4) {
      this.setAlignmentMatrix(id, options.alignmentMatrix4x4);
    }
    if (this.activeSplatId === null) {
      this.activeSplatId = id;
    }
    this.onDirtyCb?.();
  }

  public unloadSplat(id: string): void {
    const rec = this.entities.get(id);
    if (!rec) return;
    rec.entity.destroy();
    rec.asset.unload();
    if (rec.objectUrl) URL.revokeObjectURL(rec.objectUrl);
    this.entities.delete(id);
    if (this.activeSplatId === id) this.activeSplatId = null;
  }

  public setActiveSplat(id: string | null): void {
    this.activeSplatId = id;
    for (const [eid, rec] of this.entities) {
      rec.entity.enabled = eid === id;
    }
  }

  public setVisibleSplats(ids: string[]): void {
    const set = new Set(ids);
    for (const [eid, rec] of this.entities) {
      rec.entity.enabled = set.has(eid);
    }
  }

  public setAlignmentMatrix(id: string, mat4: Mat4Tuple): void {
    const rec = this.entities.get(id);
    if (!rec || !this.pc) return;
    const m = new this.pc.Mat4();
    m.data.set(mat4);
    const pos = m.getTranslation();
    const rot = new this.pc.Quat().setFromMat4(m);
    const scl = m.getScale();
    rec.entity.setLocalPosition(pos);
    rec.entity.setLocalRotation(rot);
    rec.entity.setLocalScale(scl);
  }

  public setCamera(pose: CameraPoseInput, aspect: number): void {
    if (!this.cameraEntity || !this.pc) return;
    const cam = this.cameraEntity.camera;
    cam.projection = this.pc.PROJECTION_PERSPECTIVE;
    cam.fov = pose.fovVerticalDeg;
    cam.aspectRatio = Math.max(0.1, aspect);
    cam.nearClip = pose.nearClip ?? 0.05;
    cam.farClip = pose.farClip ?? 500;
    this.cameraEntity.setLocalPosition(pose.pos[0], pose.pos[1], pose.pos[2]);
    this.cameraEntity.setLocalRotation(
      pose.rotQuat[0],
      pose.rotQuat[1],
      pose.rotQuat[2],
      pose.rotQuat[3],
    );
  }

  public setTopDownOrtho(
    enabled: boolean,
    centerXZ: [number, number],
    halfExtentM: number,
    maxSliceY: number,
  ): void {
    if (!this.cameraEntity || !this.pc) return;
    const cam = this.cameraEntity.camera;
    if (!enabled) {
      cam.projection = this.pc.PROJECTION_PERSPECTIVE;
      return;
    }
    cam.projection = this.pc.PROJECTION_ORTHOGRAPHIC;
    cam.orthoHeight = halfExtentM;
    cam.nearClip = 20; // Height-Slice near clipping plane above ceiling
    cam.farClip = 120;
    this.cameraEntity.setLocalPosition(centerXZ[0], maxSliceY + 20, centerXZ[1]);
    this.cameraEntity.lookAt(centerXZ[0], 0, centerXZ[1], 0, 0, -1);
  }

  public setHeightSlice(_enabled: boolean, _maxY: number): void {
    // Handled via orthographic nearClip in setTopDownOrtho on PlayCanvas
  }

  public setColorMatch(_colorMatch: ColorMatch): void {
    // Color grading hooks available when custom PlayCanvas shader chunks are mounted
  }

  public setDensityHeatmap(_enabled: boolean): void {
    // Optional debug visualization
  }

  public setSplatBudget(maxSplats: number): void {
    this.splatBudget = maxSplats;
    if (this.app?.scene?.gsplat) {
      this.app.scene.gsplat.lodUpdateAngle = 90;
    }
  }

  public raycastScreen(_ndcX: number, _ndcY: number): Vec3 | null {
    // Ground-plane intersection fallback at Y = 0
    if (!this.cameraEntity || !this.pc) return null;
    const cam = this.cameraEntity.camera;
    const from = cam.screenToWorld((_ndcX * 0.5 + 0.5) * this.width, (0.5 - _ndcY * 0.5) * this.height, 0.1);
    const to = cam.screenToWorld((_ndcX * 0.5 + 0.5) * this.width, (0.5 - _ndcY * 0.5) * this.height, 50);
    const dy = to.y - from.y;
    if (Math.abs(dy) < 1e-5) return null;
    const t = -from.y / dy;
    if (t < 0) return null;
    return [from.x + (to.x - from.x) * t, 0, from.z + (to.z - from.z) * t];
  }

  public raycastGroundFallback(ndcX: number, ndcY: number): Vec3 | null {
    return this.raycastScreen(ndcX, ndcY);
  }

  public resize(width: number, height: number): void {
    if (!this.app || width <= 0 || height <= 0) return;
    this.width = width;
    this.height = height;
    this.app.resizeCanvas(width, height);
  }

  public render(): void {
    if (!this.app) return;
    this.app.renderNextFrame = true;
    if (typeof this.app.render === 'function') {
      this.app.render();
    }
  }

  public getStats(): RendererStats {
    return {
      backendName: this.backendName,
      activeSplatId: this.activeSplatId,
      loadedSplatCount: this.entities.size,
      splatBudget: this.splatBudget,
      width: this.width,
      height: this.height,
    };
  }

  public dispose(): void {
    for (const id of [...this.entities.keys()]) {
      this.unloadSplat(id);
    }
    this.app?.destroy();
    this.app = null;
    this.cameraEntity = null;
  }
}
