/**
 * Periodic table layout for element variant selection.
 *
 * The table has to place every element once, keep the f-block on its own rows,
 * and say the right thing under each symbol: the chosen variant, the implied
 * default, "未选" when a choice is required, or "—" when the set lacks it.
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

const { TABLE_SYMBOLS, elementPosition, buildPeriodicCells, periodicSummary, MAIN_TABLE_ROWS } = await loadModule('./periodic-table.ts');

/** A candidate as the library view reports it. */
function variant(key, extra = {}) {
  return {
    key,
    variant: key,
    titel: key === '' ? 'Ti' : `Ti_${key}`,
    date: '06Sep2000',
    functional: 'PAW_PBE',
    folder: key === '' ? 'Ti' : `Ti_${key}`,
    collides: false,
    zval: 12,
    enmax: 274.729,
    compressed: false,
    ...extra,
  };
}

test('every element sits exactly once, in the right column', () => {
  const seen = new Set();
  for (const symbol of TABLE_SYMBOLS) {
    const position = elementPosition(symbol);
    assert.ok(position, `${symbol} has a position`);
    const [row, column] = position;
    assert.ok(row >= 1 && row <= 9, `${symbol} row in range`);
    assert.ok(column >= 1 && column <= 18, `${symbol} column in range`);
    const cellKey = `${row}:${column}`;
    assert.equal(seen.has(cellKey), false, `${symbol} does not share ${cellKey}`);
    seen.add(cellKey);
  }
  assert.equal(TABLE_SYMBOLS.length, 118, 'the whole table is covered');

  assert.deepEqual(elementPosition('H'), [1, 1]);
  assert.deepEqual(elementPosition('He'), [1, 18]);
  assert.deepEqual(elementPosition('Ti'), [4, 4], 'group 4, period 4');
  assert.deepEqual(elementPosition('O'), [2, 16], 'group 16, period 2');
  assert.deepEqual(elementPosition('La'), [6, 3], 'La keeps group 3 in the main table');
  assert.deepEqual(elementPosition('Ce'), [8, 3], 'the f-block starts at Ce, so nothing repeats');
  assert.deepEqual(elementPosition('Lu'), [8, 16]);
  assert.deepEqual(elementPosition('Ac'), [7, 3]);
  assert.deepEqual(elementPosition('Lr'), [9, 16]);
  assert.equal(elementPosition('Xx'), undefined, 'an unknown symbol has no place');
});

test('a cell says what is chosen, what is implied, and what still needs a choice', () => {
  const cells = buildPeriodicCells({
    Ti: [variant(''), variant('pv')],
    O: [variant('', { titel: 'O', folder: 'O' })],
    // `H/` is the default; `H_AE/` is a special all-electron variant of it.
    H: [
      variant('', { titel: 'H', folder: 'H' }),
      variant('', { titel: 'H', folder: 'H_AE' }),
    ],
  }, { Ti: 'pv' });

  const bySymbol = Object.fromEntries(cells.map((cell) => [cell.symbol, cell]));
  assert.equal(bySymbol.Ti.caption, 'pv', 'a stored decision is shown under the symbol');
  assert.equal(bySymbol.Ti.current, 'pv');
  assert.equal(bySymbol.Ti.needsChoice, false);

  assert.equal(bySymbol.O.caption, '默认', 'a single bare potential is implied, not undecided');
  assert.equal(bySymbol.O.needsChoice, false);

  assert.equal(bySymbol.H.caption, '默认', 'the folder named like the element is its default, even beside H_AE');
  assert.equal(bySymbol.H.needsChoice, false, 'hydrogen must not be blocked by the all-electron variant');

  assert.equal(bySymbol.Fe.available, false, 'an element the set lacks is still drawn');
  assert.equal(bySymbol.Fe.caption, '—');
  assert.equal(bySymbol.Fe.needsChoice, false);
  assert.match(bySymbol.Fe.title, /该集合中没有/);

  assert.equal(bySymbol.Ti.title.includes('Ti_pv'), true, 'the tooltip names the chosen dataset');
  assert.equal(cells.length, 118, 'the table is always complete');
});

test('without a folder named like the element, a bare collision still needs a choice', () => {
  const cells = buildPeriodicCells({
    // No `B/` directory: two candidates claim the empty variant and nothing says
    // which is the default, so the tile must ask.
    B: [
      variant('', { titel: 'B', folder: 'B_one' }),
      variant('', { titel: 'B', folder: 'B_two' }),
    ],
  }, {});
  const b = cells.find((cell) => cell.symbol === 'B');
  assert.equal(b.caption, '未选');
  assert.equal(b.needsChoice, true);
  assert.equal(b.variants.length, 2, 'both options stay available for the menu');
});

test('an element with several variants and no bare default must be chosen', () => {
  const cells = buildPeriodicCells({
    Ti: [variant('pv'), variant('sv')],
  }, {});
  const ti = cells.find((cell) => cell.symbol === 'Ti');
  assert.equal(ti.caption, '未选');
  assert.equal(ti.needsChoice, true, 'neither variant may be assumed');
  assert.equal(ti.variants.length, 2, 'both options stay available for the menu');

  const decided = buildPeriodicCells({ Ti: [variant('pv'), variant('sv')] }, { Ti: 'sv' });
  const tiDecided = decided.find((cell) => cell.symbol === 'Ti');
  assert.equal(tiDecided.caption, 'sv');
  assert.equal(tiDecided.needsChoice, false);
});

test('an element the set ships only as variants shows the built-in pick', () => {
  // `potpaw_PBE.54` has no `K/` directory at all — only K_pv, K_sv, K_sv_GW.
  const cells = buildPeriodicCells({
    K: [variant('pv'), variant('sv'), variant('sv_GW')],
    Ba: [variant('sv'), variant('sv_GW')],
    // A set that lacks the curated variant (Y wants `sv`) must still ask rather
    // than fall back to something else.
    Y: [variant('pv'), variant('sv_GW')],
  }, {});
  const bySymbol = Object.fromEntries(cells.map((cell) => [cell.symbol, cell]));
  assert.equal(bySymbol.K.caption, 'pv', 'the built-in pick is shown, not 未选');
  assert.equal(bySymbol.K.needsChoice, false);
  assert.equal(bySymbol.K.current, undefined, 'it is the plugin default, not a stored decision');
  assert.equal(bySymbol.Ba.caption, 'sv');
  assert.equal(bySymbol.Y.caption, '未选', 'the set has no Y_sv, so nothing may be assumed');
  assert.equal(bySymbol.Y.needsChoice, true);
});

test('a stored decision still beats the built-in pick', () => {
  const cells = buildPeriodicCells({ K: [variant('pv'), variant('sv')] }, { K: 'sv' });
  const k = cells.find((cell) => cell.symbol === 'K');
  assert.equal(k.caption, 'sv');
  assert.equal(k.current, 'sv');
  assert.equal(k.needsChoice, false);
});

test('the f-block rows are marked so the layout can separate them', () => {
  const cells = buildPeriodicCells({}, {});
  const bySymbol = Object.fromEntries(cells.map((cell) => [cell.symbol, cell]));
  assert.equal(bySymbol.Fe.fBlock, false);
  assert.equal(bySymbol.La.fBlock, false, 'La is in the main table');
  assert.equal(bySymbol.Ce.fBlock, true);
  assert.equal(bySymbol.Lu.fBlock, true);
  assert.equal(bySymbol.Th.fBlock, true);
  assert.equal(bySymbol.Lr.fBlock, true);
  assert.equal(MAIN_TABLE_ROWS, 7);
});

test('the summary counts what is available, decided and still required', () => {
  const cells = buildPeriodicCells({
    Ti: [variant(''), variant('pv')],
    O: [variant('', { titel: 'O' })],
    H: [variant('', { titel: 'H' }), variant('', { titel: 'H', key: 'H_AE', folder: 'H_AE', collides: true })],
  }, { Ti: 'pv', H: 'H_AE' });
  const stats = periodicSummary(cells);
  assert.equal(stats.available, 3);
  assert.equal(stats.decided, 2);
  assert.equal(stats.needing, 0, 'H was decided, so nothing is outstanding');
});
