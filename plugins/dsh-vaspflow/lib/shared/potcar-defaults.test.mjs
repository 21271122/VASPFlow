/**
 * Built-in variant choices for elements a set ships only as variants.
 *
 * These are the plugin's defaults, not the user's decisions: they must apply only
 * where the chosen set actually offers the variant, and must never override a
 * saved choice.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_VARIANTS,
  builtinVariantKey,
  builtinVariants,
} from './potcar-defaults.js';

test('the curated picks cover exactly the elements potpaw_PBE.54 leaves open', () => {
  // These nine have no plain `<Element>/` directory, so without a pick every
  // structure containing them is unbuildable.
  assert.deepEqual(
    Object.keys(DEFAULT_VARIANTS).sort(),
    ['Ba', 'Ca', 'Cs', 'K', 'Nb', 'Rb', 'Sr', 'Y', 'Zr'],
  );
  assert.deepEqual(
    { ...DEFAULT_VARIANTS },
    { K: 'pv', Ca: 'pv', Rb: 'pv', Nb: 'pv', Sr: 'sv', Y: 'sv', Zr: 'sv', Cs: 'sv', Ba: 'sv' },
    'pv where both are offered, sv where it is the only non-GW option',
  );
  for (const variant of Object.values(DEFAULT_VARIANTS)) {
    assert.notEqual(variant, 'sv_GW', 'a GW potential is never a plain-DFT default');
    assert.equal(variant.endsWith('_GW'), false);
  }
});

test('a default applies only when the set offers that variant', () => {
  assert.equal(builtinVariantKey('K', ['pv', 'sv', 'sv_GW']), 'pv');
  assert.equal(builtinVariantKey('K', [{ key: 'pv' }, { key: 'sv' }]), 'pv', 'candidates work as well as keys');
  assert.equal(builtinVariantKey('K', ['sv', 'sv_GW']), undefined, 'an older set without K_pv must not be forced');
  assert.equal(builtinVariantKey('K', []), undefined);
  assert.equal(builtinVariantKey('Ti', ['', 'pv']), undefined, 'Ti is not curated');
  assert.equal(builtinVariantKey('Xx', ['pv']), undefined);
});

test('the map for one set lists only what that set can satisfy', () => {
  const elements = {
    K: [{ key: 'pv', variant: 'pv' }, { key: 'sv', variant: 'sv' }],
    Ba: [{ key: 'sv', variant: 'sv' }, { key: 'sv_GW', variant: 'sv_GW' }],
    Sr: [{ key: 'sv_GW', variant: 'sv_GW' }],
    Ti: [{ key: '', variant: '' }, { key: 'pv', variant: 'pv' }],
  };
  assert.deepEqual(builtinVariants(elements), { K: 'pv', Ba: 'sv' }, 'Sr is skipped: no plain sv in this set');
  assert.deepEqual(builtinVariants({}), {});
  assert.deepEqual(builtinVariants(undefined), {});
});
