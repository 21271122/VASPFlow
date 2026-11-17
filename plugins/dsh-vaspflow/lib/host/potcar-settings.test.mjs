/**
 * Persisted POTCAR library settings and collection resolution (施工清单 P1).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  readSettings,
  patchSettings,
  resolveCollection,
  withDeclaredVersion,
} from './potcar-settings.js';

function tempFile() {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'vaspflow-settings-'));
  return join(root, 'nested', 'potcar-settings.json');
}

test('stored settings are normalized, never guessed', () => {
  assert.deepEqual(normalizeSettings(undefined), { ...DEFAULT_SETTINGS });
  const normalized = normalizeSettings({
    libraryId: ' local ',
    root: ' D:\\potpaw ',
    collections: [
      { id: 'PBE', name: 'PBE', version: '5.4' },
      { id: 'PBE', name: 'duplicate id' },
      { name: 'no id' },
      null,
    ],
    defaultCollectionId: 'PBE',
    variants: { Ti: 'pv', O: '' },
  });
  assert.equal(normalized.libraryId, 'local');
  assert.equal(normalized.root, 'D:\\potpaw');
  assert.deepEqual(normalized.collections, [{ id: 'PBE', name: 'PBE', version: '5.4' }], 'duplicates and malformed rows are dropped');
  assert.equal(normalized.defaultCollectionId, 'PBE');
  assert.deepEqual(normalized.variants, { Ti: 'pv', O: '' });
});

test('a dangling default collection is cleared, a version is never inferred', () => {
  const normalized = normalizeSettings({ collections: [{ id: 'A', name: 'A' }], defaultCollectionId: 'gone' });
  assert.equal(normalized.defaultCollectionId, '');
  assert.equal(normalized.collections[0].version, '', 'the directory name does not become a version');

  const declared = withDeclaredVersion({ id: 'A', name: 'A', elements: {} }, normalizeSettings({ collections: [{ id: 'A', name: 'potpaw_PBE.54', version: 'PBE.54' }] }));
  assert.equal(declared.version, 'PBE.54', 'the user-declared version label is attached');
  assert.equal(declared.name, 'potpaw_PBE.54', 'the user-declared label wins over the folder name');
  const undeclared = withDeclaredVersion({ id: 'B', name: 'B', elements: {} }, normalizeSettings({ collections: [] }));
  assert.equal(undeclared.name, 'B', 'without a declaration the folder name stands');
});

test('settings round-trip atomically and merge patches', () => {
  const file = tempFile();
  assert.deepEqual(readSettings(file), { ...DEFAULT_SETTINGS }, 'a missing file reads as defaults');

  const first = patchSettings(file, {
    libraryId: 'local',
    root: 'D:\\potpaw',
    collections: [{ id: 'PBE', name: 'PBE', version: '5.4' }],
    defaultCollectionId: 'PBE',
    variants: { Ti: 'pv' },
  });
  assert.equal(first.defaultCollectionId, 'PBE');
  assert.ok(fs.existsSync(file));
  assert.deepEqual(fs.readdirSync(join(file, '..')).filter((name) => name.endsWith('.tmp')), [], 'no temporary file is left behind');
  assert.deepEqual(readSettings(file), first);

  // Adding a variant keeps the earlier mapping.
  const merged = patchSettings(file, { variants: { O: '' } });
  assert.deepEqual(merged.variants, { Ti: 'pv', O: '' });
  // Clearing ONE element is a null in the patch: the others survive, so the UI
  // can withdraw a single decision without dropping the whole mapping.
  const withdrawn = patchSettings(file, { variants: { Ti: null } });
  assert.deepEqual(withdrawn.variants, { O: '' }, 'a null entry removes exactly that mapping');
  // Clearing the variants mapping is explicit.
  const cleared = patchSettings(file, { variants: null });
  assert.deepEqual(cleared.variants, {});

  // A new root drops the previous registrations unless they are re-declared.
  const moved = patchSettings(file, { root: 'E:\\other' });
  assert.deepEqual(moved.collections, []);
  assert.equal(moved.defaultCollectionId, '');
  assert.equal(moved.root, 'E:\\other');
});

test('the collection comes from the recipe, then the default, never from another set', () => {
  const settings = normalizeSettings({
    collections: [{ id: 'PBE', name: 'PBE' }, { id: 'GGA', name: 'GGA' }],
    defaultCollectionId: 'PBE',
  });
  const collections = [{ id: 'PBE', name: 'PBE', elements: {} }, { id: 'GGA', name: 'GGA', elements: {} }];

  assert.equal(resolveCollection(settings, collections, { collectionId: 'GGA' }).collection.id, 'GGA', 'a recipe names its set');
  assert.equal(resolveCollection(settings, collections, {}).collection.id, 'PBE', 'without one the configured default applies');
  const unknown = resolveCollection(settings, collections, { collectionId: 'missing' });
  assert.equal(unknown.collection, null);
  assert.match(unknown.error, /势库集合不存在/);

  const single = resolveCollection(normalizeSettings({ root: 'D:\\x' }), [{ id: 'only', name: 'only' }], {});
  assert.equal(single.collection.id, 'only', 'a single scanned set needs no explicit choice');

  const ambiguous = resolveCollection(normalizeSettings({ collections: [{ id: 'A' }, { id: 'B' }] }), [{ id: 'A' }, { id: 'B' }], {});
  assert.equal(ambiguous.collection, null);
  assert.match(ambiguous.error, /多个集合/);
});
