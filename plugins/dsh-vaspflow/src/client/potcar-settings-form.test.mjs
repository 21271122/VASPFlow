/**
 * POTCAR library settings form → host patch (施工清单 P1).
 *
 * The decisions that can silently corrupt a library are tested here: what gets
 * registered, which default survives, and how a withdrawn variant decision is
 * expressed so the host removes exactly that one mapping.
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

const { effectiveDefaultCollection, potcarMappingRows, potcarSettingsPatch } = await loadModule('./potcar-settings-form.ts');

function collections() {
  return [
    {
      id: 'potpaw_PBE.54',
      name: 'potpaw_PBE.54',
      elements: {
        O: [{ variant: '' }],
        Ti: [{ variant: '', enmax: 274.729 }, { variant: 'pv', enmax: 274.729 }, { variant: 'sv', enmax: 274.729 }],
      },
    },
    { id: 'potpaw_GGA', name: 'potpaw_GGA', elements: { Ti: [{ variant: '' }], N: [{ variant: '' }] } },
  ];
}

test('a default set is only kept while it is still registered', () => {
  assert.equal(effectiveDefaultCollection(collections(), 'potpaw_GGA'), 'potpaw_GGA', 'an explicit choice wins');
  assert.equal(effectiveDefaultCollection(collections(), ''), '', 'several sets need a decision');
  assert.equal(effectiveDefaultCollection([collections()[0]], ''), 'potpaw_PBE.54', 'one set needs no choice');
  assert.equal(effectiveDefaultCollection(collections(), 'gone'), '', 'a stale choice is not silently replaced by another set');
  assert.equal(effectiveDefaultCollection([], 'potpaw_PBE.54'), '', 'nothing indexed, nothing default');
});

test('only elements that need or carry a decision are listed', () => {
  const rows = potcarMappingRows(collections(), 'potpaw_PBE.54', {});
  assert.deepEqual(rows.map((row) => row.element), ['Ti'], 'O has one candidate, so it asks nothing');

  const kept = potcarMappingRows(collections(), 'potpaw_PBE.54', { O: '', Ti: 'pv' });
  assert.deepEqual(kept.map((row) => row.element), ['O', 'Ti'], 'an existing decision stays visible so it can be changed');

  assert.deepEqual(potcarMappingRows(collections(), 'potpaw_GGA', {}), [], 'the single candidate of each element needs no decision');
  assert.deepEqual(potcarMappingRows(collections(), 'gone', {}), [], 'no selected set, no rows');
});

test('the patch registers only indexed sets and keeps the declared versions', () => {
  const patch = potcarSettingsPatch({
    root: '  D:\\pot\\potpaw  ',
    collections: collections(),
    versions: { 'potpaw_PBE.54': ' 5.4 ', potpaw_GGA: '', vanished: '9.9' },
    defaultCollectionId: 'potpaw_PBE.54',
    mappings: {},
    autoAssemble: true,
    storedVariants: {},
  });
  assert.equal(patch.root, 'D:\\pot\\potpaw', 'the root is trimmed, never resolved');
  assert.deepEqual(patch.collections, [
    { id: 'potpaw_PBE.54', name: 'potpaw_PBE.54', version: '5.4' },
    { id: 'potpaw_GGA', name: 'potpaw_GGA', version: '' },
  ], 'a set that is no longer indexed is not registered');
  assert.equal(patch.defaultCollectionId, 'potpaw_PBE.54');
  assert.equal(patch.autoAssemble, true);
});

test('a vanished default is dropped instead of saved as a dangling id', () => {
  const patch = potcarSettingsPatch({
    root: 'D:\\pot',
    collections: [collections()[0]],
    versions: {},
    defaultCollectionId: 'potpaw_GGA',
    mappings: {},
    autoAssemble: false,
    storedVariants: {},
  });
  assert.equal(patch.defaultCollectionId, '');
  assert.equal(patch.autoAssemble, false);
});

test('a withdrawn variant becomes null while the other decisions survive', () => {
  const patch = potcarSettingsPatch({
    root: 'D:\\pot',
    collections: collections(),
    versions: {},
    defaultCollectionId: 'potpaw_PBE.54',
    // Ti is still decided; N was withdrawn by clearing its Select.
    mappings: { Ti: 'pv' },
    autoAssemble: false,
    storedVariants: { Ti: '', O: '', N: '' },
  });
  assert.deepEqual(patch.variants, { Ti: 'pv', O: null, N: null }, 'removed decisions are explicit nulls');

  // The bare element is a real decision and is kept as ''.
  const bare = potcarSettingsPatch({
    root: 'D:\\pot',
    collections: collections(),
    versions: {},
    defaultCollectionId: 'potpaw_PBE.54',
    mappings: { Ti: '' },
    autoAssemble: false,
    storedVariants: { Ti: 'pv' },
  });
  assert.deepEqual(bare.variants, { Ti: '' });
});

test('an empty index does not unregister a working library', () => {
  // A scan that failed (or had not finished) leaves the dialog with no indexed
  // collections. Saving then must not send `collections: []`, which would wipe a
  // registration the user already made — that is how a configured library
  // silently turned into "root set, no set chosen".
  const failed = potcarSettingsPatch({
    root: 'D:\\Projects\\VASPFlow-0.2\\POTCAR\\PBE',
    collections: [],
    versions: {},
    defaultCollectionId: '',
    mappings: {},
    autoAssemble: false,
    storedVariants: {},
  });
  assert.equal('collections' in failed, false, 'the host keeps what it already had');
  assert.equal('defaultCollectionId' in failed, false);
  assert.equal(failed.root, 'D:\\Projects\\VASPFlow-0.2\\POTCAR\\PBE', 'the root the user typed is still saved');

  // A real index still registers normally.
  const ok = potcarSettingsPatch({
    root: 'D:\\pot',
    collections: collections(),
    versions: {},
    defaultCollectionId: 'potpaw_PBE.54',
    mappings: {},
    autoAssemble: false,
    storedVariants: {},
  });
  assert.equal(ok.collections.length, 2);
  assert.equal(ok.defaultCollectionId, 'potpaw_PBE.54');
});
