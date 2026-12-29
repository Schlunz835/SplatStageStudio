import {
  clampPitchDeg,
  eulerDegToQuat,
  quatToEulerDeg,
  resolveSlidingCollision,
  rotateVec3ByQuat,
  type NavigationMode,
  type Quat,
  type Vec3,
  type WalkableArea,
} from '@splatstage/core';

export interface FreeCameraState {
  pos: Vec3;
  yawDeg: number;
  pitchDeg: number;
  fovDeg: number;
}

export interface InputControllerCallbacks {
  onFirst3DInput: () => void;
  onCameraChanged: () => void;
  onAttempt2DDrag: () => void;
  onRaycastGround: (ndcX: number, ndcY: number) => Vec3 | null;
  onTapMeasurePoint?: (ndcX: number, ndcY: number) => void;
  onTogglePlay: () => void;
  onReturnToTour: () => void;
  onToggleFullscreen: () => void;
  onToggleSubtitles: () => void;
  getIs3DAllowed: () => boolean;
  getNavMode: () => NavigationMode;
  getWalkableArea: () => WalkableArea | undefined;
  isMeasureMode: () => boolean;
}

export class FreeRoamInputController {
  private cam: FreeCameraState = {
    pos: [0, 1.6, 3],
    yawDeg: 0,
    pitchDeg: 0,
    fovDeg: 45,
  };
  private targetPos: Vec3 = [0, 1.6, 3];
  private keys = new Set<string>();
  private dragging = false;
  private dragMoved = false;
  private downX = 0;
  private downY = 0;
  private lastX = 0;
  private lastY = 0;
  private activePointerId: number | null = null;
  private pinchDist = 0;
  private joystickVec: [number, number] = [0, 0];
  private orbitCenter: Vec3 = [0, 1.4, 0];
  private orbitRadius = 3.2;

  private cleanupFns: Array<() => void> = [];

  constructor(
    private readonly targetEl: HTMLElement,
    private readonly cb: InputControllerCallbacks,
  ) {
    this.bindEvents();
  }

  public syncFromPose(pos: Vec3, rotQuat: Quat, fovDeg: number): void {
    const euler = quatToEulerDeg(rotQuat);
    this.cam = {
      pos: [...pos],
      yawDeg: euler.yaw,
      pitchDeg: euler.pitch,
      fovDeg,
    };
    this.targetPos = [...pos];
    const forward = rotateVec3ByQuat([0, 0, -1], rotQuat);
    this.orbitCenter = [
      pos[0] + forward[0] * 3.0,
      pos[1] + forward[1] * 3.0,
      pos[2] + forward[2] * 3.0,
    ];
    this.orbitRadius = 3.0;
  }

  public setTargetPosition(pos: Vec3): void {
    this.targetPos = [...pos];
    this.cb.onCameraChanged();
  }

  public setJoystickVector(dx: number, dy: number): void {
    this.joystickVec = [dx, dy];
    if ((Math.abs(dx) > 0.05 || Math.abs(dy) > 0.05) && this.cb.getIs3DAllowed()) {
      this.cb.onFirst3DInput();
      this.cb.onCameraChanged();
    }
  }

  public getCameraPose(): { pos: Vec3; rotQuat: Quat; fovVerticalDeg: number } {
    return {
      pos: [...this.cam.pos],
      rotQuat: eulerDegToQuat(this.cam.yawDeg, this.cam.pitchDeg, 0),
      fovVerticalDeg: this.cam.fovDeg,
    };
  }

  public step(dtSec: number): boolean {
    let moved = false;
    const clampedDt = Math.min(0.1, Math.max(0.001, dtSec));
    const speed = 2.8;
    let fwd = 0;
    let strafe = 0;

    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) fwd += 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) fwd -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) strafe += 1;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) strafe -= 1;

    fwd -= this.joystickVec[1];
    strafe += this.joystickVec[0];

    const navMode = this.cb.getNavMode();
    if ((Math.abs(fwd) > 0.01 || Math.abs(strafe) > 0.01) && navMode !== 'look') {
      const q = eulerDegToQuat(this.cam.yawDeg, 0, 0);
      const forwardDir = rotateVec3ByQuat([0, 0, -1], q);
      const rightDir = rotateVec3ByQuat([1, 0, 0], q);
      const stepDist = speed * clampedDt;
      const moveX = (forwardDir[0] * fwd + rightDir[0] * strafe) * stepDist;
      const moveZ = (forwardDir[2] * fwd + rightDir[2] * strafe) * stepDist;
      if (navMode === 'orbit') {
        this.orbitCenter = [this.orbitCenter[0] + moveX, this.orbitCenter[1], this.orbitCenter[2] + moveZ];
      }
      this.targetPos = [this.targetPos[0] + moveX, this.targetPos[1], this.targetPos[2] + moveZ];
      moved = true;
    }

    // Exponential damping toward targetPos with walkable-area sliding collision
    const alpha = 1 - Math.exp(-10 * clampedDt);
    const desired: Vec3 = [
      this.cam.pos[0] + (this.targetPos[0] - this.cam.pos[0]) * alpha,
      this.cam.pos[1] + (this.targetPos[1] - this.cam.pos[1]) * alpha,
      this.cam.pos[2] + (this.targetPos[2] - this.cam.pos[2]) * alpha,
    ];
    if (
      Math.abs(desired[0] - this.cam.pos[0]) > 1e-4 ||
      Math.abs(desired[1] - this.cam.pos[1]) > 1e-4 ||
      Math.abs(desired[2] - this.cam.pos[2]) > 1e-4
    ) {
      const prev = this.cam.pos;
      this.cam.pos = resolveSlidingCollision(this.cam.pos, desired, this.cb.getWalkableArea());
      // Prevent targetPos from drifting far outside walls when sliding
      if (Math.hypot(this.cam.pos[0] - prev[0], this.cam.pos[2] - prev[2]) < 1e-5) {
        this.targetPos = [...this.cam.pos];
      } else {
        this.targetPos = [
          this.cam.pos[0] + (this.targetPos[0] - this.cam.pos[0]) * 0.65,
          this.cam.pos[1],
          this.cam.pos[2] + (this.targetPos[2] - this.cam.pos[2]) * 0.65,
        ];
      }
      moved = true;
    }

    return moved;
  }

  private toNdc(clientX: number, clientY: number): [number, number] {
    const rect = this.targetEl.getBoundingClientRect();
    const x = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    const y = -(((clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1);
    return [x, y];
  }

  private walkToScreenPoint(clientX: number, clientY: number): void {
    const [nx, ny] = this.toNdc(clientX, clientY);
    const hit = this.cb.onRaycastGround(nx, ny);
    if (!hit) return;
    this.cb.onFirst3DInput();
    const area = this.cb.getWalkableArea();
    const eyeY = area?.defaultEyeHeightM ?? this.cam.pos[1];
    this.targetPos = resolveSlidingCollision(this.cam.pos, [hit[0], eyeY, hit[2]], area);
    this.cb.onCameraChanged();
  }

  private bindEvents(): void {
    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      if (this.cb.isMeasureMode()) {
        const [nx, ny] = this.toNdc(e.clientX, e.clientY);
        this.cb.onTapMeasurePoint?.(nx, ny);
        return;
      }
      this.dragging = true;
      this.dragMoved = false;
      this.downX = e.clientX;
      this.downY = e.clientY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.activePointerId = e.pointerId;
      try {
        this.targetEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if synthetic pointer event
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      if (Math.hypot(e.clientX - this.downX, e.clientY - this.downY) > 4) {
        this.dragMoved = true;
      }
      this.lastX = e.clientX;
      this.lastY = e.clientY;

      if (!this.cb.getIs3DAllowed()) {
        if (this.dragMoved) this.cb.onAttempt2DDrag();
        return;
      }

      if (!this.dragMoved) return;

      this.cb.onFirst3DInput();
      const area = this.cb.getWalkableArea();
      const nav = this.cb.getNavMode();

      if (nav === 'orbit') {
        this.cam.yawDeg -= dx * 0.28;
        this.cam.pitchDeg = clampPitchDeg(this.cam.pitchDeg - dy * 0.22, area);
        const q = eulerDegToQuat(this.cam.yawDeg, this.cam.pitchDeg, 0);
        const back = rotateVec3ByQuat([0, 0, this.orbitRadius], q);
        this.targetPos = [
          this.orbitCenter[0] + back[0],
          this.orbitCenter[1] + back[1],
          this.orbitCenter[2] + back[2],
        ];
      } else {
        this.cam.yawDeg -= dx * 0.24;
        this.cam.pitchDeg = clampPitchDeg(this.cam.pitchDeg - dy * 0.2, area);
      }
      this.cb.onCameraChanged();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!this.dragging) return;
      const wasDrag = this.dragMoved;
      this.dragging = false;
      if (this.activePointerId !== null) {
        try {
          if (this.targetEl.hasPointerCapture(this.activePointerId)) {
            this.targetEl.releasePointerCapture(this.activePointerId);
          }
        } catch {
          // Ignore
        }
        this.activePointerId = null;
      }
      // Click-to-walk on single tap when navigationMode === 'click'
      if (!wasDrag && this.cb.getIs3DAllowed() && this.cb.getNavMode() === 'click') {
        this.walkToScreenPoint(e.clientX, e.clientY);
      }
    };

    const onDblClick = (e: MouseEvent) => {
      if (!this.cb.getIs3DAllowed() || this.cb.getNavMode() === 'look' || this.cb.isMeasureMode()) return;
      this.walkToScreenPoint(e.clientX, e.clientY);
    };

    const onWheel = (e: WheelEvent) => {
      if (!this.cb.getIs3DAllowed()) return;
      e.preventDefault();
      this.cb.onFirst3DInput();
      const nav = this.cb.getNavMode();
      if (nav === 'look') {
        this.cam.fovDeg = Math.max(22, Math.min(78, this.cam.fovDeg + e.deltaY * 0.03));
        this.cb.onCameraChanged();
        return;
      }
      if (nav === 'orbit') {
        this.orbitRadius = Math.max(1.0, Math.min(10.0, this.orbitRadius + Math.sign(e.deltaY) * 0.35));
        const q = eulerDegToQuat(this.cam.yawDeg, this.cam.pitchDeg, 0);
        const back = rotateVec3ByQuat([0, 0, this.orbitRadius], q);
        this.targetPos = [
          this.orbitCenter[0] + back[0],
          this.orbitCenter[1] + back[1],
          this.orbitCenter[2] + back[2],
        ];
        this.cb.onCameraChanged();
        return;
      }
      const q = eulerDegToQuat(this.cam.yawDeg, this.cam.pitchDeg, 0);
      const forward = rotateVec3ByQuat([0, 0, -1], q);
      const move = -Math.sign(e.deltaY) * 0.5;
      this.targetPos = [
        this.targetPos[0] + forward[0] * move,
        this.targetPos[1],
        this.targetPos[2] + forward[2] * move,
      ];
      this.cb.onCameraChanged();
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        this.dragging = false;
        this.pinchDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY,
        );
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && this.cb.getIs3DAllowed()) {
        e.preventDefault();
        this.cb.onFirst3DInput();
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY,
        );
        const delta = dist - this.pinchDist;
        this.pinchDist = dist;
        if (this.cb.getNavMode() === 'look') {
          this.cam.fovDeg = Math.max(22, Math.min(78, this.cam.fovDeg - delta * 0.08));
        } else {
          const q = eulerDegToQuat(this.cam.yawDeg, 0, 0);
          const forward = rotateVec3ByQuat([0, 0, -1], q);
          this.targetPos = [
            this.targetPos[0] + forward[0] * delta * 0.015,
            this.targetPos[1],
            this.targetPos[2] + forward[2] * delta * 0.015,
          ];
        }
        this.cb.onCameraChanged();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (this.targetEl.offsetParent === null) return;
      const target = e.target as HTMLElement | null;
      if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.tagName === 'SELECT') {
        return;
      }
      this.keys.add(e.code);
      if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
        if (this.cb.getIs3DAllowed()) {
          e.preventDefault();
          this.cb.onFirst3DInput();
          this.cb.onCameraChanged();
        }
      } else if (e.code === 'Space') {
        e.preventDefault();
        this.cb.onTogglePlay();
      } else if (e.code === 'KeyR') {
        this.cb.onReturnToTour();
      } else if (e.code === 'KeyF') {
        this.cb.onToggleFullscreen();
      } else if (e.code === 'KeyC') {
        this.cb.onToggleSubtitles();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      this.keys.delete(e.code);
    };

    this.targetEl.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    this.targetEl.addEventListener('dblclick', onDblClick);
    this.targetEl.addEventListener('wheel', onWheel, { passive: false });
    this.targetEl.addEventListener('touchstart', onTouchStart, { passive: true });
    this.targetEl.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    this.cleanupFns.push(
      () => this.targetEl.removeEventListener('pointerdown', onPointerDown),
      () => window.removeEventListener('pointermove', onPointerMove),
      () => window.removeEventListener('pointerup', onPointerUp),
      () => this.targetEl.removeEventListener('dblclick', onDblClick),
      () => this.targetEl.removeEventListener('wheel', onWheel),
      () => this.targetEl.removeEventListener('touchstart', onTouchStart),
      () => this.targetEl.removeEventListener('touchmove', onTouchMove),
      () => window.removeEventListener('keydown', onKeyDown),
      () => window.removeEventListener('keyup', onKeyUp),
    );
  }

  public dispose(): void {
    for (const fn of this.cleanupFns) fn();
    this.cleanupFns = [];
  }
}
