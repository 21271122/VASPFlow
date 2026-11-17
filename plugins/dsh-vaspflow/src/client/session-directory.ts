/**
 * dsh-vaspflow client: resolve the directory the VASP panel should show.
 *
 * Resolution order (施工清单 D1/D2/D4):
 *   1. the directory the user set on THIS session's panel (temporary);
 *   2. the session's `workingDirectory` projection (the committed current dir);
 *   3. the session's original cwd, when the projection records nothing;
 *   4. nothing — the panel shows its "choose a directory" state.
 *
 * Pure functions only: the DSH hooks that supply the projection and cwd live in
 * `native-sidebar.tsx`, so this ordering can be tested without a browser.
 */

export type SessionDirectorySource = 'manual' | 'projection' | 'cwd' | 'none';

export interface SessionDirectoryInput {
  /** True while the panel follows the session (so any manual value is ignored). */
  followSession: boolean;
  /** The panel's temporary directory for this session, '' when unset. */
  manualPath: string;
  /** `useProjection('workingDirectory')` — null/undefined when nothing is recorded. */
  projection: string | null | undefined;
  /** The session's original cwd (the immutable header project). */
  cwd: string | undefined;
}

export interface SessionDirectoryResolution {
  path: string;
  source: SessionDirectorySource;
}

/** Trim and drop trailing separators so two spellings of one root compare equal. */
export function normalizeDirectory(path: unknown): string {
  if (typeof path !== 'string') return '';
  let value = path.trim();
  if (value === '') return '';
  // Keep a bare drive root ("C:\") and a POSIX root ("/") intact.
  while (value.length > 1 && /[\\/]$/.test(value) && !/^[A-Za-z]:[\\/]?$/.test(value)) {
    value = value.slice(0, -1);
  }
  return value;
}

/** Windows paths compare case-insensitively; POSIX paths do not. */
export function sameDirectory(left: string, right: string): boolean {
  const a = normalizeDirectory(left);
  const b = normalizeDirectory(right);
  if (a === '' || b === '') return a === b;
  const windowsStyle = /^[A-Za-z]:/.test(a) || a.includes('\\');
  return windowsStyle ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Pick the effective panel directory from the available sources.
 * @param input - the panel's temporary directory, the projection and the cwd.
 * @returns the chosen directory ('' when none is available) and where it came from.
 */
export function resolveSessionDirectory(input: SessionDirectoryInput): SessionDirectoryResolution {
  const manual = normalizeDirectory(input.manualPath);
  if (!input.followSession && manual !== '') return { path: manual, source: 'manual' };
  const projection = normalizeDirectory(input.projection);
  if (projection !== '') return { path: projection, source: 'projection' };
  const cwd = normalizeDirectory(input.cwd);
  if (cwd !== '') return { path: cwd, source: 'cwd' };
  return { path: '', source: 'none' };
}
