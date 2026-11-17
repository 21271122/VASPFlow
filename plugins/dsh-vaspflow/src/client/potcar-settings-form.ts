/**
 * dsh-vaspflow client: the POTCAR library settings form as data.
 *
 * The dialog is only form controls; the decisions that can go wrong live here,
 * where they are testable without a browser:
 *
 *  - only the sets the index actually found are registered, so a set that
 *    disappeared from disk cannot survive as a dangling registration;
 *  - a default set that is no longer registered is dropped instead of being
 *    saved as an id nothing resolves;
 *  - a variant decision the user withdrew becomes an explicit `null` (removing
 *    that element's mapping on the host) while every other decision survives;
 *  - a version label is exactly what the user typed — trimmed, never inferred.
 *
 * @module dsh-vaspflow/client/potcar-settings-form
 */
import type { PotcarSettingsPatch } from './api';

/** One indexed set, as much of it as the form needs. */
export interface PotcarFormCollection {
  id: string;
  name: string;
  elements: Record<string, Array<{
    /** What a build selects: the variant name, or the folder on a collision. */
    key: string;
    variant: string;
    titel?: string;
    date?: string;
    folder?: string;
    /** True when another dataset of this element carries the same variant name. */
    collides?: boolean;
    enmax?: number | null;
  }>>;
}

/** Everything the user can change in the dialog. */
export interface PotcarSettingsDraft {
  /** The library root the user typed. */
  root: string;
  /** Sets the host indexed for that root. */
  collections: PotcarFormCollection[];
  /** Declared version labels, keyed by collection id. */
  versions: Record<string, string>;
  /** The set the user picked as default (may name a set that is gone). */
  defaultCollectionId: string;
  /** element -> variant; `''` is a real decision for the bare element. */
  mappings: Record<string, string>;
  /** Auto-assemble a task that has no POTCAR source at all. */
  autoAssemble: boolean;
  /** The mappings already stored, so a withdrawn one can be removed. */
  storedVariants: Record<string, string>;
}

/**
 * The default set to show and save.
 *
 * An explicit choice wins while that set is still indexed; otherwise a library
 * holding exactly one set needs no decision.
 * @param collections - indexed sets.
 * @param chosen - the user's current choice.
 * @returns the effective default collection id, or '' when there is none.
 */
export function effectiveDefaultCollection(collections: PotcarFormCollection[], chosen: string): string {
  if (chosen !== '' && collections.some((collection) => collection.id === chosen)) return chosen;
  return collections.length === 1 ? collections[0].id : '';
}

/**
 * The elements that still need (or already have) a variant decision.
 *
 * An element with a single candidate needs nothing; one with several must be
 * decided once, and an existing decision stays visible so it can be changed.
 * @param collections - indexed sets.
 * @param defaultCollectionId - the set the build would use.
 * @param mappings - the draft decisions.
 * @returns one row per element, sorted by symbol.
 */
export function potcarMappingRows(
  collections: PotcarFormCollection[],
  defaultCollectionId: string,
  mappings: Record<string, string>,
): Array<{ element: string; variants: PotcarFormCollection['elements'][string] }> {
  const collection = collections.find((entry) => entry.id === defaultCollectionId);
  if (!collection) return [];
  return Object.keys(collection.elements)
    .sort((left, right) => left.localeCompare(right))
    .map((element) => ({ element, variants: collection.elements[element] ?? [] }))
    .filter((row) => row.variants.length > 1 || Object.prototype.hasOwnProperty.call(mappings, row.element));
}

/**
 * Turn the dialog's state into the settings patch to persist.
 * @param draft - the form state and what is currently stored.
 * @returns the patch, ready for `POST /potcar/settings`.
 */
export function potcarSettingsPatch(draft: PotcarSettingsDraft): PotcarSettingsPatch {
  const registered = draft.collections.map((collection) => ({
    id: collection.id,
    name: collection.name,
    version: (draft.versions[collection.id] ?? '').trim(),
  }));
  const defaultCollectionId = registered.some((entry) => entry.id === draft.defaultCollectionId)
    ? draft.defaultCollectionId
    : '';
  const variants: Record<string, string | null> = {};
  for (const [element, variant] of Object.entries(draft.mappings)) {
    if (typeof element === 'string' && element !== '') variants[element] = variant;
  }
  for (const element of Object.keys(draft.storedVariants)) {
    if (!Object.prototype.hasOwnProperty.call(draft.mappings, element)) variants[element] = null;
  }
  const patch: PotcarSettingsPatch = {
    root: draft.root.trim(),
    variants,
    autoAssemble: draft.autoAssemble === true,
  };
  // An empty index is a failed or not-yet-finished scan, not a decision to forget
  // the library. Omitting the fields keeps whatever the host already stored, so a
  // transient scan failure cannot unregister a working set.
  if (registered.length > 0) {
    patch.collections = registered;
    patch.defaultCollectionId = defaultCollectionId;
  }
  return patch;
}
