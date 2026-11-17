/**
 * Session-directory resolution and per-session panel isolation (施工清单 D1–D4).
 *
 * Pure-function ordering plus the store behaviour that makes two sessions
 * unable to see each other's directory, tasks or scan state.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

async function loadModule(file) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL(file, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  });
  return import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);
}

const { resolveSessionDirectory, normalizeDirectory, sameDirectory } = await loadModule('./session-directory.ts');
const { panelStoreFor, resetPanelStores, PanelStore } = await loadModule('./store.ts');

test('the panel follows the session directory: projection first, cwd when unrecorded', () => {
  assert.deepEqual(
    resolveSessionDirectory({ followSession: true, manualPath: '', projection: '/work/session-b', cwd: '/work/original' }),
    { path: '/work/session-b', source: 'projection' },
    'a committed workingDirectory change wins over the original cwd',
  );
  assert.deepEqual(
    resolveSessionDirectory({ followSession: true, manualPath: '', projection: null, cwd: '/work/original' }),
    { path: '/work/original', source: 'cwd' },
    'with no recorded change the original cwd is used',
  );
  assert.deepEqual(
    resolveSessionDirectory({ followSession: true, manualPath: '', projection: undefined, cwd: undefined }),
    { path: '', source: 'none' },
    'no directory at all leaves the panel asking for one',
  );
});

test('a temporary directory applies to this panel, and only while following is off', () => {
  const manual = { followSession: false, manualPath: '/tmp/inspect', projection: '/work/session-b', cwd: '/work/original' };
  assert.deepEqual(resolveSessionDirectory(manual), { path: '/tmp/inspect', source: 'manual' });
  assert.deepEqual(
    resolveSessionDirectory({ ...manual, followSession: true }),
    { path: '/work/session-b', source: 'projection' },
    'returning to follow mode ignores the remembered temporary directory',
  );
  assert.deepEqual(
    resolveSessionDirectory({ ...manual, manualPath: '   ' }),
    { path: '/work/session-b', source: 'projection' },
    'a blank temporary directory never wins',
  );
});

test('directories compare after normalization, case-insensitively on Windows paths', () => {
  assert.equal(normalizeDirectory('  D:\\work\\proj\\  '), 'D:\\work\\proj');
  assert.equal(normalizeDirectory('/work/proj///'), '/work/proj');
  assert.equal(normalizeDirectory('C:\\'), 'C:\\');
  assert.equal(normalizeDirectory('/'), '/');
  assert.equal(normalizeDirectory(undefined), '');
  assert.ok(sameDirectory('D:\\Work\\Proj', 'd:\\work\\proj'));
  assert.ok(!sameDirectory('/work/proj', '/work/Proj'), 'POSIX paths stay case-sensitive');
  assert.ok(!sameDirectory('/work/a', '/work/b'));
});

test('two sessions never share tasks, selection or scan state', () => {
  resetPanelStores();
  const a = panelStoreFor('session-a');
  const b = panelStoreFor('session-b');
  assert.notEqual(a, b, 'one store instance per session');

  a.setProjectPath('/work/a');
  a.applyScan({ project_id: 1, tasks: [{ id: 11, rel_path: 'x' }], directories: [] });
  a.setSelectedTask({ id: 11, rel_path: 'x' });

  assert.equal(b.getSnapshot().tasks.length, 0, "A's tasks must not appear in B");
  assert.equal(b.getSnapshot().projectPath, '', "A's directory must not appear in B");
  assert.equal(b.getSnapshot().selectedTask, null);

  b.setProjectPath('/work/b');
  b.applyScan({ project_id: 2, tasks: [{ id: 22, rel_path: 'y' }], directories: [] });
  assert.equal(a.getSnapshot().tasks[0].id, 11, "B's scan must not replace A's tasks");
  assert.equal(a.getSnapshot().projectId, 1);
  assert.equal(b.getSnapshot().projectId, 2);

  resetPanelStores();
});

test('a session directory change clears the stale tree and invalidates in-flight scans', () => {
  const store = new PanelStore('session-c');
  store.applySessionDirectory('/work/one');
  assert.equal(store.getSnapshot().projectPath, '/work/one');
  assert.equal(store.getSnapshot().followSession, true);

  const generation = store.beginIncrementalScan('batch-1', '/work/one');
  store.applyScan({ project_id: 7, tasks: [{ id: 1, rel_path: '.' }], directories: [] });
  assert.equal(store.getSnapshot().tasks.length, 1);

  store.applySessionDirectory('/work/two');
  const state = store.getSnapshot();
  assert.equal(state.projectPath, '/work/two');
  assert.equal(state.tasks.length, 0, 'the previous directory tree is dropped');
  assert.equal(state.projectId, null);
  assert.ok(state.scanGeneration > generation, 'in-flight scan results are now stale');
  assert.equal(state.lastScanRoot, '', 'the new directory has not been scanned yet');
});

test('a temporary directory is remembered until follow mode is restored', () => {
  const store = new PanelStore('session-d');
  store.applySessionDirectory('/work/session');
  store.setManualPath('/tmp/inspect');
  let state = store.getSnapshot();
  assert.equal(state.followSession, false);
  assert.equal(state.projectPath, '/tmp/inspect');
  assert.equal(state.sessionDir, '/work/session', 'the session directory stays known');

  // A later session-directory change must not move a temporary panel.
  store.applySessionDirectory('/work/session-2');
  assert.equal(store.getSnapshot().projectPath, '/tmp/inspect');
  assert.equal(store.getSnapshot().sessionDir, '/work/session-2');

  store.followSessionDirectory();
  state = store.getSnapshot();
  assert.equal(state.followSession, true);
  assert.equal(state.projectPath, '/work/session-2');
  assert.equal(state.manualPath, '');
});

test('late scan events from a superseded scan are ignored', () => {
  const store = new PanelStore('session-e');
  store.applySessionDirectory('/work/one');
  store.beginIncrementalScan('batch-old', '/work/one');
  store.beginIncrementalScan('batch-new', '/work/one');

  store.recordScanEvent('directory-scanned', { batchId: 'batch-old', directory: { rel_path: 'stale' }, task: { id: 9, rel_path: 'stale' } });
  assert.equal(store.getSnapshot().tasks.length, 0, 'an older batch cannot commit tasks');

  store.recordScanEvent('directory-scanned', { batchId: 'batch-new', directory: { rel_path: 'fresh' }, task: { id: 10, rel_path: 'fresh' } });
  assert.deepEqual(store.getSnapshot().tasks.map((task) => task.id), [10]);
});
