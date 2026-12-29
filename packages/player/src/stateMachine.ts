export type PlayerLifecycleState =
  | 'Loading'
  | 'Ready'
  | 'Playing2D'
  | 'Buffering'
  | 'Blending2Dto3D'
  | 'Guided3D'
  | 'FreeRoam3D'
  | 'ReturningToPath'
  | 'Paused'
  | 'Ended'
  | 'Error';

export class PlayerStateMachine {
  private current: PlayerLifecycleState = 'Loading';
  private pausedOrigin: 'Playing2D' | 'Guided3D' = 'Playing2D';
  private listeners = new Set<(state: PlayerLifecycleState, prev: PlayerLifecycleState) => void>();

  public get state(): PlayerLifecycleState {
    return this.current;
  }

  public get pausedFrom(): 'Playing2D' | 'Guided3D' {
    return this.pausedOrigin;
  }

  public isPlaying(): boolean {
    return (
      this.current === 'Playing2D' ||
      this.current === 'Blending2Dto3D' ||
      this.current === 'Guided3D' ||
      this.current === 'ReturningToPath'
    );
  }

  public isFreeRoam(): boolean {
    return this.current === 'FreeRoam3D';
  }

  public transition(next: PlayerLifecycleState): void {
    if (next === this.current) return;
    const prev = this.current;
    if (next === 'Paused') {
      if (prev === 'Playing2D') this.pausedOrigin = 'Playing2D';
      else if (prev === 'Guided3D' || prev === 'Blending2Dto3D' || prev === 'FreeRoam3D') {
        this.pausedOrigin = 'Guided3D';
      }
    }
    this.current = next;
    for (const cb of this.listeners) {
      cb(next, prev);
    }
  }

  public subscribe(cb: (state: PlayerLifecycleState, prev: PlayerLifecycleState) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}
