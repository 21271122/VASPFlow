/**
 * dsh-vaspflow client: per-session panel store.
 *
 * One DSH session owns one panel state. The native right-sidebar tab is
 * session-scoped by the host, so the store is minted per session id and never
 * shared: A's task selection, scan results and scan errors cannot leak into B,
 * and closing the tab only unmounts the view — reopening restores the state.
 *
 * Only state that is genuinely global to the plugin (build mode, workspace
 * list) lives in `host-bridge.ts`; everything the panel shows is here.
 */
import { createContext, useContext, useSyncExternalStore } from 'react';
import { normalizeDirectory, sameDirectory } from './session-directory';

export type ViewTab = 'status' | 'chart' | 'structure' | 'files';

export interface BuildTaskDetail {
  projectRoot: string;
  task: { dir?: string; template?: string; poscarSrc?: string; incarSrc?: string; kpointsSrc?: string; potcarSrc?: string; submitSrc?: string; sources?: Record<string, string>; freeAtoms?: number[]; fixedAtoms?: number[]; sdPolicy?: string; incarOverrides?: Record<string, unknown>; extraFiles?: Array<{ src?: string; dest?: string; fromTemplate?: string }> };
  result?: { status?: string; sources?: Record<string, string>; sd?: string; sdNotes?: string[]; potcar?: string; potcarPlan?: PotcarPlan; errors?: string[]; warnings?: string[]; wrote?: boolean; files?: Record<string, { source?: string; written?: string }> };
  /** Whole build batch, so the dock can show where this task sits in the group. */
  batch?: { tasks: any[]; results: any[] };
  /** Build plan identity, used to ask the host for the exact bytes it would write. */
  planId?: string;
  taskIndex?: number;
  phase: 'preview' | 'building' | 'done';
  linkPotcar: boolean;
}

/**
 * Resolved POTCAR assembly metadata for one task (host-computed, metadata only).
 *
 * Mirrors `summarizePotcarPlan` in `lib/host/potcar-builder.js`: the preview
 * carries names, hashes and target state, never the potential bytes.
 */
export interface PotcarPlan {
  libraryId?: string;
  collectionId?: string;
  collectionName?: string;
  version?: string;
  /** Species groups in POSCAR order, each with the resolved variant and source. */
  segments: Array<{
    element: string;
    /** What selected this dataset: the variant name, or its folder on a collision. */
    key?: string;
    variant?: string;
    titel?: string;
    /** Release date from TITEL; two releases can share a TITEL. */
    date?: string;
    functional?: string;
    zval?: number | null;
    enmax?: number | null;
    source?: string;
    sha256?: string;
    bytes?: number;
  }>;
  /** Combined content hash of the assembled POTCAR. */
  hash?: string;
  maxEnmax?: number | null;
  /** Elements the chosen set does not hold (the build reports an error). */
  missing?: string[];
  /** Elements whose variant still needs one decision. */
  needsChoice?: Array<{ element: string; variants: string[] }>;
  /** Existing target POTCAR state before the write. */
  targetState?: 'absent' | 'same' | 'different' | 'unreadable';
  error?: string;
}

export interface PanelState {
  /** Root the panel scans and addresses tasks from. */
  projectPath: string;
  /** Directory resolved from the session (workingDirectory projection, else cwd). */
  sessionDir: string;
  /** Directory the user typed or picked inside this session's panel; '' while following. */
  manualPath: string;
  /** True while the panel follows the session directory (the default). */
  followSession: boolean;
  projectId: number | null;
  tasks: any[];
  directories: any[];
  pendingDirectories: any[];
  failedDirectories: any[];
  scanProgress: { batchId: string; rootPath: string; scannedDirectories: number; discoveredDirectories: number } | null;
  /** Bumped on every scan start/cancel; late responses must compare against it. */
  scanGeneration: number;
  /** Root the last scan started for, so a tab reveal does not rescan the same tree. */
  lastScanRoot: string;
  scanError: string | null;
  loading: boolean;
  selectedTask: any | null;
  selectedBuildTask: BuildTaskDetail | null;
  viewTab: ViewTab;
  filterStatus: string | null;
  filterConverged: boolean | null;
  searchText: string;
}

const DIR_STORAGE_PREFIX = 'dsh-vaspflow:session-dir:';

interface StoredDirectory {
  manualPath: string;
  followSession: boolean;
}

function readStoredDirectory(sessionId: string): StoredDirectory {
  try {
    const raw = localStorage.getItem(DIR_STORAGE_PREFIX + sessionId);
    if (raw === null) return { manualPath: '', followSession: true };
    const parsed = JSON.parse(raw);
    return {
      manualPath: typeof parsed?.manualPath === 'string' ? parsed.manualPath : '',
      followSession: parsed?.followSession !== false,
    };
  } catch {
    return { manualPath: '', followSession: true };
  }
}

function writeStoredDirectory(sessionId: string, value: StoredDirectory): void {
  try {
    localStorage.setItem(DIR_STORAGE_PREFIX + sessionId, JSON.stringify(value));
  } catch {
    // storage disabled: the in-memory state still works for this page
  }
}

/** Fields cleared whenever the panel switches to another directory. */
const EMPTY_SCAN = {
  projectId: null,
  tasks: [] as any[],
  directories: [] as any[],
  pendingDirectories: [] as any[],
  failedDirectories: [] as any[],
  scanProgress: null,
  scanError: null,
  loading: false,
  selectedTask: null,
  selectedBuildTask: null,
  lastScanRoot: '',
};

export class PanelStore {
  private state: PanelState;
  private listeners = new Set<() => void>();
  private readonly sessionId: string;

  constructor(sessionId = '') {
    this.sessionId = sessionId;
    const stored = sessionId ? readStoredDirectory(sessionId) : { manualPath: '', followSession: true };
    this.state = {
      projectPath: stored.followSession ? '' : stored.manualPath,
      sessionDir: '',
      manualPath: stored.manualPath,
      followSession: stored.followSession,
      ...EMPTY_SCAN,
      scanGeneration: 0,
      selectedBuildTask: null as BuildTaskDetail | null,
      viewTab: 'chart',
      filterStatus: null,
      filterConverged: null,
      searchText: '',
    };
  }

  getSnapshot = (): PanelState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<PanelState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }

  private persistDirectory(): void {
    if (!this.sessionId) return;
    writeStoredDirectory(this.sessionId, {
      manualPath: this.state.manualPath,
      followSession: this.state.followSession,
    });
  }

  /** Cancel any in-flight scan: the bumped generation is what callers compare. */
  cancelScan(): number {
    const generation = this.state.scanGeneration + 1;
    this.set({ scanGeneration: generation });
    return generation;
  }

  setProjectPath(path: string) { this.setManualPath(path); }
  setProjectId(id: number | null) { this.set({ projectId: id }); }
  setTasks(tasks: any[]) { this.set({ tasks }); }
  setDirectories(directories: any[]) { this.set({ directories }); }
  setLoading(loading: boolean) { this.set({ loading }); }
  setSelectedTask(task: any | null) { this.set({ selectedTask: task, selectedBuildTask: null }); }
  setSelectedBuildTask(detail: BuildTaskDetail | null) { this.set({ selectedBuildTask: detail }); }
  setTaskInputCheck(taskId: number, inputCheck: any) {
    const patchTask = (task: any) => task?.id === taskId ? { ...task, input_check: inputCheck } : task;
    this.set({
      tasks: this.state.tasks.map(patchTask),
      selectedTask: patchTask(this.state.selectedTask),
    });
  }
  setViewTab(tab: ViewTab) { this.set({ viewTab: tab }); }
  setFilterStatus(status: string | null) { this.set({ filterStatus: status }); }
  setFilterConverged(converged: boolean | null) { this.set({ filterConverged: converged }); }
  setSearchText(text: string) { this.set({ searchText: text }); }

  /**
   * Adopt the directory the host resolved for this session.
   *
   * D1/D2: while following, a changed session directory replaces the scanned
   * tree and invalidates every in-flight scan, so a late response from the
   * previous directory can never be committed.
   */
  applySessionDirectory(path: string): void {
    const next = normalizeDirectory(path);
    if (next === '' || sameDirectory(next, this.state.sessionDir)) return;
    const patch: Partial<PanelState> = { sessionDir: next };
    if (this.state.followSession && !sameDirectory(next, this.state.projectPath)) {
      Object.assign(patch, EMPTY_SCAN, { projectPath: next, scanGeneration: this.state.scanGeneration + 1 });
    }
    this.set(patch);
  }

  /** D4: a temporary directory only affects this session's panel. */
  setManualPath(path: string): void {
    const next = normalizeDirectory(path);
    // Nothing to change: the same temporary directory is already in use.
    if (!this.state.followSession && sameDirectory(next, this.state.manualPath) && sameDirectory(next, this.state.projectPath)) return;
    // The requested directory IS the session directory: stay in follow mode.
    if (this.state.followSession && sameDirectory(next, this.state.sessionDir) && sameDirectory(next, this.state.projectPath)) return;
    this.set({
      followSession: false,
      manualPath: next,
      projectPath: next,
      ...EMPTY_SCAN,
      scanGeneration: this.state.scanGeneration + 1,
    });
    this.persistDirectory();
  }

  /** D4: return to automatic following of the session directory. */
  followSessionDirectory(): void {
    const path = this.state.sessionDir;
    this.set({
      followSession: true,
      manualPath: '',
      projectPath: path,
      ...EMPTY_SCAN,
      scanGeneration: this.state.scanGeneration + 1,
    });
    this.persistDirectory();
  }

  reset() {
    this.state = {
      ...this.state,
      ...EMPTY_SCAN,
      scanGeneration: this.state.scanGeneration + 1,
      selectedBuildTask: null,
      viewTab: 'chart',
      filterStatus: null,
      filterConverged: null,
      searchText: '',
    };
    this.listeners.forEach((fn) => fn());
  }

  /** Start an incremental scan; the returned generation identifies its results. */
  beginIncrementalScan(batchId: string, rootPath = this.state.projectPath): number {
    const generation = this.state.scanGeneration + 1;
    this.set({
      projectId: null,
      tasks: [],
      directories: [],
      pendingDirectories: [],
      failedDirectories: [],
      selectedTask: null,
      scanProgress: { batchId, rootPath, scannedDirectories: 0, discoveredDirectories: 0 },
      scanError: null,
      loading: true,
      scanGeneration: generation,
      lastScanRoot: rootPath,
    });
    return generation;
  }

  recordScanEvent(type: string, event: any) {
    const progress = this.state.scanProgress;
    if (!progress || event.batchId !== progress.batchId) return;
    const rel = event.directory?.rel_path;
    if (type === 'directory-discovered' && event.directory) {
      if (this.state.directories.some((item) => item.rel_path === rel) || this.state.pendingDirectories.some((item) => item.rel_path === rel)) return;
      this.set({ pendingDirectories: [...this.state.pendingDirectories, event.directory], scanProgress: { ...progress, discoveredDirectories: progress.discoveredDirectories + 1 } });
      return;
    }
    if (type === 'directory-scanned' && event.directory) {
      const nextDirectories = rel === '.' || this.state.directories.some((item) => item.rel_path === rel)
        ? this.state.directories
        : [...this.state.directories, event.directory];
      const nextTasks = event.task
        ? [...this.state.tasks.filter((item) => item.rel_path !== event.task.rel_path), event.task]
        : this.state.tasks;
      this.set({
        directories: nextDirectories,
        tasks: nextTasks,
        pendingDirectories: this.state.pendingDirectories.filter((item) => item.rel_path !== rel),
        scanProgress: { ...progress, scannedDirectories: progress.scannedDirectories + 1 },
      });
      return;
    }
    if (type === 'directory-failed' && event.directory) {
      this.set({
        pendingDirectories: this.state.pendingDirectories.filter((item) => item.rel_path !== rel),
        failedDirectories: [...this.state.failedDirectories.filter((item) => item.rel_path !== rel), { ...event.directory, reason: event.reason || '无法读取目录' }],
      });
      return;
    }
    if (type === 'scan-complete') {
      this.applyScan(event);
      this.set({ pendingDirectories: [], failedDirectories: event.failedDirectories || [], scanProgress: null, loading: false });
      return;
    }
    if (type === 'scan-failed') {
      this.failIncrementalScan(event.batchId, event.error);
    }
  }

  failIncrementalScan(batchId?: string, reason?: string) {
    if (batchId && this.state.scanProgress?.batchId !== batchId) return;
    this.set({ pendingDirectories: [], scanProgress: null, scanError: reason || '扫描失败，请检查目录是否存在且可读取', loading: false });
  }

  /**
   * Merge a scan result into the store.
   * @param preserveSelection - keep the currently selected task when true
   *   (used by the reverse-linkage poll refresh; open/refresh buttons reset).
   */
  applyScan(result: any, preserveSelection = false) {
    const selected = this.state.selectedTask;
    let nextSelected: any | null = null;
    if (preserveSelection && selected) {
      const found = (result.tasks || []).find((t: any) => t.id === selected.id);
      nextSelected = found ?? selected;
    }
    this.set({
      projectId: result.project_id,
      tasks: result.tasks || [],
      directories: result.directories || [],
      pendingDirectories: [],
      failedDirectories: result.failedDirectories || [],
      scanProgress: null,
      scanError: null,
      selectedTask: nextSelected,
    });
  }
}

const stores = new Map<string, PanelStore>();

/** The panel store of one DSH session (a stable instance for the page lifetime). */
export function panelStoreFor(sessionId?: string | null): PanelStore {
  const key = sessionId || '__unscoped__';
  let store = stores.get(key);
  if (store === undefined) {
    store = new PanelStore(key === '__unscoped__' ? '' : key);
    stores.set(key, store);
  }
  return store;
}

/** Release a session's panel state (session closed / plugin unloaded). */
export function releasePanelStore(sessionId?: string | null): void {
  if (!sessionId) return;
  stores.delete(sessionId);
}

/** Test/teardown helper: drop every session instance. */
export function resetPanelStores(): void {
  stores.clear();
}

/** Session-scoped store handle for the components rendered inside the tab. */
export const PanelStoreContext = createContext<PanelStore | null>(null);

/** The store actions of the enclosing session panel. */
export function usePanelActions(): PanelStore {
  const store = useContext(PanelStoreContext) ?? panelStoreFor(null);
  return store;
}

/** React hook reading the enclosing session panel state. */
export function usePanelStore(): PanelState {
  const store = usePanelActions();
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
