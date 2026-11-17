/**
 * dsh-vaspflow host: persisted POTCAR library settings.
 *
 * The user configures the library once (root directory, registered
 * collections, a default collection, and confirmed element -> variant
 * mappings); builds and the model only reference the saved ids. The version
 * label is whatever the user declared — it is never guessed from a directory
 * name, and the actual identity of a build stays its source hashes.
 *
 * @module dsh-vaspflow/host/potcar-settings
 */
import fs from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomic } from './atomic-file.js';

/** An unconfigured library: no root, no collection, no mappings. */
export const DEFAULT_SETTINGS = Object.freeze({
  libraryId: '',
  root: '',
  collections: [],
  defaultCollectionId: '',
  variants: {},
  /** Fill a task that has no POTCAR source at all from the default collection. */
  autoAssemble: false,
});

function asString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeCollection(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = asString(raw.id);
  if (id === '') return null;
  return {
    id,
    name: asString(raw.name) || id,
    version: asString(raw.version),
  };
}

/**
 * Coerce stored settings into the documented shape.
 *
 * Unknown fields are dropped, malformed collection rows are dropped, and a
 * `defaultCollectionId` that is not registered is cleared rather than kept as a
 * dangling id.
 * @param raw - whatever was read from disk (or a client request).
 * @returns a complete settings object.
 */
export function normalizeSettings(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const collections = [];
  const seen = new Set();
  for (const entry of Array.isArray(value.collections) ? value.collections : []) {
    const collection = normalizeCollection(entry);
    if (collection && !seen.has(collection.id)) {
      seen.add(collection.id);
      collections.push(collection);
    }
  }
  const defaultCollectionId = asString(value.defaultCollectionId);
  const variants = {};
  if (value.variants && typeof value.variants === 'object' && !Array.isArray(value.variants)) {
    for (const [element, variant] of Object.entries(value.variants)) {
      const key = asString(element);
      if (key === '') continue;
      variants[key] = typeof variant === 'string' ? variant.trim() : '';
    }
  }
  return {
    libraryId: asString(value.libraryId),
    root: asString(value.root),
    collections,
    defaultCollectionId: seen.has(defaultCollectionId) ? defaultCollectionId : '',
    variants,
    autoAssemble: value.autoAssemble === true,
  };
}

/**
 * Read settings from disk.
 * @param file - absolute settings path.
 * @returns normalized settings; defaults when the file is missing or unreadable.
 */
export function readSettings(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizeSettings(raw);
  } catch {
    return normalizeSettings(DEFAULT_SETTINGS);
  }
}

/**
 * Merge one settings patch into the stored settings and write it atomically.
 *
 * A patch may add a registered collection, change the root (which drops the
 * collection registrations that no longer belong to it), or confirm variant
 * mappings; nothing is inferred. A mapping set to `null` is removed, so the UI
 * can clear one element without dropping every other decision.
 * @param file - absolute settings path.
 * @param patch - partial settings to merge.
 * @returns the settings now on disk.
 */
export function patchSettings(file, patch) {
  const current = readSettings(file);
  const incoming = patch && typeof patch === 'object' ? patch : {};
  const mergedVariants = incoming.variants === null
    ? {}
    : { ...current.variants, ...(incoming.variants ?? {}) };
  for (const [element, variant] of Object.entries(mergedVariants)) {
    if (variant === null || variant === undefined) delete mergedVariants[element];
  }
  const next = normalizeSettings({
    ...current,
    ...incoming,
    // A new root invalidates the previously registered collections unless the
    // caller re-registers them explicitly.
    collections: incoming.collections ?? (incoming.root !== undefined && asString(incoming.root) !== current.root ? [] : current.collections),
    variants: mergedVariants,
  });
  fs.mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, next);
  return next;
}

/**
 * Find the collection a build should assemble from.
 *
 * Explicit request (recipe) beats the configured default; nothing falls back to
 * "some other set" silently.
 * @param settings - normalized settings.
 * @param collections - indexed collections from the library scan.
 * @param recipe - optional `{ collectionId }` from the build request.
 * @returns `{ collection, error }`.
 */
export function resolveCollection(settings, collections, recipe) {
  const requested = asString(recipe?.collectionId);
  if (requested !== '') {
    const found = collections.find((collection) => collection.id === requested);
    return found ? { collection: found, error: null } : { collection: null, error: `势库集合不存在：${requested}` };
  }
  const fallback = settings.defaultCollectionId;
  if (fallback !== '') {
    const found = collections.find((collection) => collection.id === fallback);
    return found ? { collection: found, error: null } : { collection: null, error: `默认势库集合不存在：${fallback}` };
  }
  if (collections.length === 1) return { collection: collections[0], error: null };
  return { collection: null, error: '未选择势库集合，且势库中有多个集合' };
}

/**
 * Attach the user-declared label and version to an indexed collection.
 *
 * The folder on disk may be named `PBE` while the user knows it as
 * `potpaw_PBE.54`; their label wins for display, and the version is theirs alone
 * — it is never inferred from a directory name.
 * @param collection - one collection from the library scan.
 * @param settings - normalized settings.
 * @returns the collection with `name` and `version` from the declaration.
 */
export function withDeclaredVersion(collection, settings) {
  const declared = settings.collections.find((entry) => entry.id === collection.id);
  return {
    ...collection,
    name: declared?.name || collection.name,
    version: declared?.version ?? '',
  };
}
