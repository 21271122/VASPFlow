/**
 * dsh-vaspflow client: plugin-global bridge state.
 *
 * Everything that belongs to the plugin rather than to one session lives here:
 * the host-wide build mode (preview vs direct write), its error banner, the DSH
 * workspace list, and the conversation callbacks the panel needs. Per-session
 * scan/selection state stays in `store.ts`, so a session switch can never show
 * another session's tasks or errors.
 */
import { useSyncExternalStore } from 'react';
import type { Task } from './api';

export interface WorkspaceOption {
  value: string;
  label: string;
}

export interface HostBridgeState {
  /** null = unknown (the mode route has not answered yet). */
  buildDryRun: boolean | null;
  /** Non-empty when the VASPFlow host routes are missing or outdated. */
  buildModeError: string | null;
  workspaceItems: WorkspaceOption[];
  /** True when the host reports a source checkout (development build). */
  development: boolean;
}

let state: HostBridgeState = { buildDryRun: null, buildModeError: null, workspaceItems: [], development: false };
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((fn) => fn());
}

function set(patch: Partial<HostBridgeState>): void {
  state = { ...state, ...patch };
  emit();
}

export function subscribeHostBridge(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function hostBridgeSnapshot(): HostBridgeState {
  return state;
}

export function setBuildDryRun(dryRun: boolean): void {
  set({ buildDryRun: dryRun });
}

export function setBuildModeError(error: string | null): void {
  set({ buildModeError: error });
}

export function setWorkspaceItems(items: WorkspaceOption[]): void {
  set({ workspaceItems: items });
}

export function setDevelopment(development: boolean): void {
  set({ development });
}

/** React hook reading the plugin-global bridge state. */
export function useHostBridge(): HostBridgeState {
  return useSyncExternalStore(subscribeHostBridge, hostBridgeSnapshot, hostBridgeSnapshot);
}

/**
 * Conversation callbacks supplied by the plugin entry: putting a task context
 * into the composer, and pointing the panel at a DSH workspace.
 */
export const hostActions: {
  analyzeTask?: (task: Task, draft?: string) => void;
  /** Resolve a workspace id to its directory (undefined when unknown). */
  pickWorkspace?: (id: string) => string | undefined;
} = {};
