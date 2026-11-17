/**
 * dsh-vaspflow shared: built-in variant choices for elements that ship without a
 * default potential.
 *
 * `potpaw_PBE.54` has no plain `<Element>/` directory for the alkali metals, the
 * alkaline earths and the early transition metals: only `_pv`, `_sv` and `_sv_GW`
 * variants exist. Without a choice those elements make every structure that
 * contains them unbuildable, so the plugin ships a curated pick:
 *
 * - `_pv` where both are offered — the semicore p states are usually enough and
 *   the potential is markedly cheaper (K: ENMAX 117 vs 259);
 * - `_sv` where it is the only non-GW option (Sr, Y, Zr, Cs, Ba);
 * - never `_GW`, which is generated for GW calculations and skews plain DFT.
 *
 * This is a *fallback*: a variant the user saved always wins, and an entry is
 * ignored when the chosen set does not offer that key. Nothing here is inferred
 * from a directory name at run time.
 *
 * @module dsh-vaspflow/shared/potcar-defaults
 */

/** Element -> the variant the plugin uses when the user has not decided. */
export const DEFAULT_VARIANTS = Object.freeze({
  K: 'pv',
  Ca: 'pv',
  Rb: 'pv',
  Nb: 'pv',
  Sr: 'sv',
  Y: 'sv',
  Zr: 'sv',
  Cs: 'sv',
  Ba: 'sv',
});

/** The selection key of one candidate, matching `potcar-builder`'s rule. */
function keyOf(candidate) {
  return candidate?.key ?? candidate?.variant ?? '';
}

/**
 * The built-in variant for an element, but only if this set actually offers it.
 *
 * A default that the set lacks must be ignored rather than reported: pointing the
 * plugin at an LDA set or an older PBE release should not make K unusable.
 * @param element - element symbol.
 * @param available - the candidates (or their keys) the set offers for it.
 * @returns the key to use, or undefined when there is no applicable default.
 */
export function builtinVariantKey(element, available) {
  const wanted = DEFAULT_VARIANTS[element];
  if (typeof wanted !== 'string' || wanted === '') return undefined;
  const keys = Array.isArray(available)
    ? available.map((entry) => (typeof entry === 'string' ? entry : keyOf(entry)))
    : [];
  return keys.includes(wanted) ? wanted : undefined;
}

/**
 * Every applicable built-in choice for one set, as an element -> key map.
 *
 * Useful for showing the effective decision without storing it: a saved setting
 * still takes precedence because callers merge this first.
 * @param elements - the set's candidates, keyed by element symbol.
 * @returns only the elements this set can satisfy.
 */
export function builtinVariants(elements) {
  const resolved = {};
  for (const element of Object.keys(DEFAULT_VARIANTS)) {
    const key = builtinVariantKey(element, elements?.[element] ?? []);
    if (key !== undefined) resolved[element] = key;
  }
  return resolved;
}
