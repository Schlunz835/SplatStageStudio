import { create } from 'zustand';
import {
  createEmptyProject,
  secToUs,
  snapManifestTimelineToFps,
  snapUsToFps,
  type SprojProject,
  type TimelineFps,
  type TimeUs,
} from '@splatstage/core';
import { buildDemoAssetRegistry, buildDemoProjectTemplate } from '../utils/demoGenerator';

export type WorkspaceMode = 'scene' | 'cut' | 'export';

export interface MatchCutTarget {
  transitionId?: string;
  videoClipId?: string;
  splatClipId?: string;
}

export type TimelineSelection =
  | { kind: 'visual'; id: string }
  | { kind: 'audio'; id: string }
  | { kind: 'overlay'; id: string }
  | { kind: 'transition'; id: string }
  | { kind: 'zone'; id: string }
  | { kind: 'chapter'; id: string }
  | null;

export interface LocalAssetRecord {
  logicalPath: string;
  name: string;
  url: string;
  bytes?: Uint8Array;
  file?: File;
  byteLength?: number;
  persistedUrl?: string;
  persist?: boolean;
}

const AUTOSAVE_KEY = 'splatstage_autosave_sproj_v2';

let autosaveTimer: number | null = null;
function scheduleAutosave(proj: SprojProject): void {
  if (autosaveTimer !== null) {
    window.clearTimeout(autosaveTimer);
  }
  autosaveTimer = window.setTimeout(() => {
    autosaveTimer = null;
    try {
      localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(proj));
    } catch {
      // Ignore storage quota issues
    }
  }, 300);
}

interface ProjectStoreState {
  project: SprojProject;
  workspace: WorkspaceMode;
  sceneFocusTab: 'align' | 'zones';
  playheadUs: TimeUs;
  isPlaying: boolean;
  pilotMode: boolean;
  demoLoading: boolean;
  selectedClipId: string | null;
  selection: TimelineSelection;
  selectedKeyframeIndex: number | null;
  matchCutModalOpen: boolean;
  matchCutTarget: MatchCutTarget | null;
  timelineZoomPxPerSec: number;

  undoStack: SprojProject[];
  redoStack: SprojProject[];
  assetRegistry: Record<string, LocalAssetRecord>;

  setWorkspace: (mode: WorkspaceMode) => void;
  setSceneFocusTab: (tab: 'align' | 'zones') => void;
  setPlayheadUs: (us: TimeUs) => void;
  setIsPlaying: (playing: boolean) => void;
  setPilotMode: (on: boolean) => void;
  setSelectedClipId: (id: string | null) => void;
  setSelection: (sel: TimelineSelection) => void;
  setSelectedKeyframeIndex: (idx: number | null) => void;
  setMatchCutModalOpen: (open: boolean, target?: MatchCutTarget | null) => void;
  setTimelineZoom: (pxPerSec: number) => void;
  setFps: (fps: TimelineFps) => void;

  commitProject: (mutator: (draft: SprojProject) => void) => void;
  pushUndoSnapshot: () => void;
  updateProjectSilent: (mutator: (draft: SprojProject) => void) => void;
  replaceProject: (proj: SprojProject) => void;
  undo: () => void;
  redo: () => void;

  registerAsset: (logicalPath: string, record: LocalAssetRecord) => void;
  unregisterAsset: (logicalPath: string) => void;
  resolveAssetUrl: (logicalPath: string) => string;
  hasAsset: (logicalPath: string) => boolean;
  rehydrateServerMedia: () => Promise<void>;
  loadDemoProject: () => Promise<void>;
  restoreAutosaveIfAny: () => Promise<boolean>;
}

function cloneProject(proj: SprojProject): SprojProject {
  return JSON.parse(JSON.stringify(proj)) as SprojProject;
}

function encodeMediaPath(logicalPath: string): string {
  return logicalPath.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

async function persistAssetToServer(logicalPath: string, data: Blob | Uint8Array): Promise<void> {
  try {
    const body =
      data instanceof Blob
        ? data
        : new Blob([new Uint8Array(data).buffer], { type: 'application/octet-stream' });
    const res = await fetch(`/api/media/${encodeMediaPath(logicalPath)}`, {
      method: 'PUT',
      body,
    });
    if (!res.ok) return;
    const payload = (await res.json()) as { ok?: boolean; url?: string; bytes?: number };
    if (!payload?.ok || !payload.url) return;
    useProjectStore.setState((s) => {
      const existing = s.assetRegistry[logicalPath];
      if (!existing) return s;
      return {
        assetRegistry: {
          ...s.assetRegistry,
          [logicalPath]: {
            ...existing,
            persistedUrl: payload.url,
            byteLength: payload.bytes ?? existing.byteLength,
          },
        },
      };
    });
  } catch {
    // Ignore when Companion Server is offline
  }
}

export const useProjectStore = create<ProjectStoreState>((set, get) => ({
  project: createEmptyProject('Unbenannte Raumtour'),
  workspace: 'cut',
  sceneFocusTab: 'align',
  playheadUs: 0,
  isPlaying: false,
  pilotMode: false,
  demoLoading: false,
  selectedClipId: null,
  selection: null,
  selectedKeyframeIndex: null,
  matchCutModalOpen: false,
  matchCutTarget: null,
  timelineZoomPxPerSec: 64,

  undoStack: [],
  redoStack: [],
  assetRegistry: {},

  setWorkspace: (mode) => set({ workspace: mode, isPlaying: false, pilotMode: false }),
  setSceneFocusTab: (tab) => set({ sceneFocusTab: tab }),
  setPlayheadUs: (us) =>
    set((s) => {
      const dur = s.project.manifest.project.durationUs;
      const clamped = Math.max(0, Math.min(dur, Math.round(us)));
      const snapped = snapUsToFps(clamped, s.project.manifest.project.fps);
      return {
        playheadUs: Math.max(0, Math.min(dur, snapped)),
      };
    }),
  setIsPlaying: (playing) => set({ isPlaying: playing }),
  setPilotMode: (on) => set({ pilotMode: on }),
  setSelectedClipId: (id) =>
    set({
      selectedClipId: id,
      selection: id ? { kind: 'visual', id } : null,
      selectedKeyframeIndex: null,
    }),
  setSelection: (sel) =>
    set({
      selection: sel,
      selectedClipId: sel?.kind === 'visual' ? sel.id : get().selectedClipId,
    }),
  setSelectedKeyframeIndex: (idx) => set({ selectedKeyframeIndex: idx }),
  setMatchCutModalOpen: (open, target) =>
    set({
      matchCutModalOpen: open,
      matchCutTarget: open ? (target ?? null) : null,
      isPlaying: false,
      pilotMode: false,
    }),
  setTimelineZoom: (pxPerSec) => set({ timelineZoomPxPerSec: Math.max(20, Math.min(800, pxPerSec)) }),
  setFps: (fps) => {
    get().commitProject((d) => {
      d.manifest.project.fps = fps;
      snapManifestTimelineToFps(d.manifest);
    });
    set((s) => ({
      playheadUs: Math.max(
        0,
        Math.min(
          s.project.manifest.project.durationUs,
          snapUsToFps(s.playheadUs, fps),
        ),
      ),
    }));
  },

  commitProject: (mutator) => {
    const prev = get().project;
    const next = cloneProject(prev);
    mutator(next);
    next.updatedAt = new Date().toISOString();
    try {
      localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota issues
    }
    set((s) => ({
      project: next,
      undoStack: [...s.undoStack.slice(-50), prev],
      redoStack: [],
    }));
  },

  pushUndoSnapshot: () => {
    const snap = cloneProject(get().project);
    set((s) => ({
      undoStack: [...s.undoStack.slice(-50), snap],
      redoStack: [],
    }));
  },

  updateProjectSilent: (mutator) => {
    const next = cloneProject(get().project);
    mutator(next);
    next.updatedAt = new Date().toISOString();
    scheduleAutosave(next);
    set({ project: next });
  },

  replaceProject: (proj) => {
    const firstVis = proj.manifest.timeline.visualTrack[0]?.id ?? null;
    set({
      project: cloneProject(proj),
      undoStack: [],
      redoStack: [],
      playheadUs: 0,
      isPlaying: false,
      pilotMode: false,
      selectedClipId: firstVis,
      selection: firstVis ? { kind: 'visual', id: firstVis } : null,
      selectedKeyframeIndex: 0,
    });
    void get().rehydrateServerMedia();
  },

  undo: () =>
    set((s) => {
      if (s.undoStack.length === 0) return s;
      const previous = s.undoStack[s.undoStack.length - 1];
      return {
        project: previous,
        undoStack: s.undoStack.slice(0, -1),
        redoStack: [...s.redoStack, s.project],
      };
    }),

  redo: () =>
    set((s) => {
      if (s.redoStack.length === 0) return s;
      const next = s.redoStack[s.redoStack.length - 1];
      return {
        project: next,
        undoStack: [...s.undoStack, s.project],
        redoStack: s.redoStack.slice(0, -1),
      };
    }),

  registerAsset: (logicalPath, record) => {
    const byteLength = record.byteLength ?? record.file?.size ?? record.bytes?.byteLength;
    set((s) => ({
      assetRegistry: {
        ...s.assetRegistry,
        [logicalPath]: { ...record, byteLength },
      },
    }));
    if (record.persist !== false && !record.persistedUrl && (record.file || record.bytes)) {
      void persistAssetToServer(logicalPath, (record.file ?? record.bytes)!);
    }
  },

  unregisterAsset: (logicalPath) => {
    const rec = get().assetRegistry[logicalPath];
    if (!rec) return;
    if (rec.url.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(rec.url);
      } catch {
        // Ignore invalid blob URLs
      }
    }
    set((s) => {
      const next = { ...s.assetRegistry };
      delete next[logicalPath];
      return { assetRegistry: next };
    });
  },

  resolveAssetUrl: (logicalPath) => {
    const rec = get().assetRegistry[logicalPath];
    if (rec) return rec.url;
    if (logicalPath.startsWith('splats/demo/') || logicalPath.includes('scene.spz')) {
      return '/sample-assets/demo/scene.spz';
    }
    return logicalPath;
  },

  hasAsset: (logicalPath) => {
    if (!logicalPath) return false;
    if (get().assetRegistry[logicalPath]) return true;
    if (
      logicalPath.startsWith('blob:') ||
      logicalPath.startsWith('http://') ||
      logicalPath.startsWith('https://') ||
      logicalPath.startsWith('/api/media/') ||
      logicalPath.startsWith('/sample-assets/') ||
      logicalPath.startsWith('/exports/')
    ) {
      return true;
    }
    return logicalPath.startsWith('splats/demo/') || logicalPath.includes('scene.spz');
  },

  rehydrateServerMedia: async () => {
    try {
      const res = await fetch('/api/media-index');
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        items?: Array<{ logicalPath: string; url: string; bytes: number }>;
      };
      if (!data?.ok || !Array.isArray(data.items) || data.items.length === 0) return;
      set((s) => {
        let changed = false;
        const nextRegistry = { ...s.assetRegistry };
        for (const item of data.items!) {
          if (!nextRegistry[item.logicalPath]) {
            nextRegistry[item.logicalPath] = {
              logicalPath: item.logicalPath,
              name: item.logicalPath.split('/').pop() ?? item.logicalPath,
              url: item.url,
              byteLength: item.bytes,
              persistedUrl: item.url,
              persist: false,
            };
            changed = true;
          }
        }
        return changed ? { assetRegistry: nextRegistry } : s;
      });
    } catch {
      // Offline / no Companion Server
    }
  },

  loadDemoProject: async () => {
    if (get().demoLoading) return;
    set({ demoLoading: true, isPlaying: false, pilotMode: false });
    try {
      const { registry, hasVideo, videoMime, videoPath } = await buildDemoAssetRegistry();
      const demo = buildDemoProjectTemplate(hasVideo, videoPath, videoMime);
      try {
        localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(demo));
      } catch {
        // Ignore
      }
      set({
        project: demo,
        assetRegistry: registry,
        undoStack: [],
        redoStack: [],
        playheadUs: secToUs(hasVideo ? 3.5 : 0),
        selectedClipId: 'seg_demo',
        selection: { kind: 'visual', id: 'seg_demo' },
        selectedKeyframeIndex: 0,
        isPlaying: false,
      });
    } finally {
      set({ demoLoading: false });
    }
  },

  restoreAutosaveIfAny: async () => {
    await get().rehydrateServerMedia();
    try {
      const raw = localStorage.getItem(AUTOSAVE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw) as SprojProject;
      if (!parsed?.manifest?.project?.durationUs) return false;

      const firstVis =
        parsed.manifest.timeline.visualTrack.find((c) => c.kind === '3dgs')?.id ??
        parsed.manifest.timeline.visualTrack[0]?.id ??
        null;

      set({
        project: parsed,
        selectedClipId: firstVis,
        selection: firstVis ? { kind: 'visual', id: firstVis } : null,
        selectedKeyframeIndex: 0,
      });

      // Automatically rehydrate synthetic demo media assets after reload so video/audio never 404
      if (parsed.manifest.project.id === 'demo_tour') {
        const { registry } = await buildDemoAssetRegistry();
        set((s) => ({
          assetRegistry: { ...registry, ...s.assetRegistry },
        }));
      }
      return true;
    } catch {
      return false;
    }
  },
}));
