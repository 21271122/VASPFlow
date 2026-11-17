/**
 * POTCAR assembly presentation (施工清单 P3/P4).
 *
 * The host sends metadata only; these helpers turn it into the strings the
 * build detail and the chat card show, so both surfaces cannot drift apart.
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

const {
  variantLabel,
  formatNumber,
  shortHash,
  targetStateLabel,
  potcarSegments,
  potcarPlanLines,
  potcarAssemblyTitle,
  potcarAssemblyClause,
  potcarAssemblyHint,
} = await loadModule('./potcar-view.ts');

/** The metadata shape `summarizePotcarPlan` produces for a Ti + O assembly. */
function plan(overrides = {}) {
  return {
    libraryId: 'local',
    collectionId: 'potpaw_PBE.54',
    collectionName: 'potpaw_PBE.54',
    version: '5.4',
    segments: [
      {
        element: 'Ti', variant: 'pv', titel: 'Ti_pv', functional: 'PAW_PBE', zval: 10, enmax: 274.729,
        source: 'D:\\pot\\potpaw_PBE.54\\Ti_pv\\POTCAR', sha256: 'a'.repeat(64), bytes: 244,
      },
      {
        element: 'O', variant: '', titel: 'O', functional: 'PAW_PBE', zval: 6, enmax: 400,
        source: 'D:\\pot\\potpaw_PBE.54\\O\\POTCAR', sha256: 'b'.repeat(64), bytes: 240,
      },
    ],
    hash: 'c'.repeat(64),
    maxEnmax: 400,
    targetState: 'absent',
    ...overrides,
  };
}

test('a bare element is labelled 默认, a variant keeps its spelling', () => {
  assert.equal(variantLabel(''), '默认');
  assert.equal(variantLabel(undefined), '默认');
  assert.equal(variantLabel(null), '默认');
  assert.equal(variantLabel('pv'), 'pv');
  assert.equal(variantLabel(' sv '), 'sv');
});

test('missing numbers and hashes never render as undefined', () => {
  assert.equal(formatNumber(274.729), '274.729');
  assert.equal(formatNumber(null), '—');
  assert.equal(formatNumber(undefined), '—');
  assert.equal(formatNumber(Number.NaN), '—');
  assert.equal(shortHash('d'.repeat(64)), 'd'.repeat(12));
  assert.equal(shortHash(''), '—');
  assert.equal(shortHash(undefined), '—');
});

test('the target state says what a confirmation will do', () => {
  assert.match(targetStateLabel('absent'), /新建/);
  assert.match(targetStateLabel('same'), /一致/);
  assert.match(targetStateLabel('different'), /覆盖/);
  assert.match(targetStateLabel('unreadable'), /无法读取/);
  assert.match(targetStateLabel(undefined), /未检查/);
});

test('each segment shows its TITEL, ZVAL/ENMAX, hash and source', () => {
  const rows = potcarSegments(plan());
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.titel), ['Ti_pv', 'O']);
  assert.equal(rows[0].label, 'Ti_pv', 'the full TITEL name identifies the dataset');
  assert.equal(rows[1].label, 'O');
  assert.equal(rows[0].detail, 'ZVAL 10 · ENMAX 274.729 eV');
  assert.equal(rows[0].hash, 'a'.repeat(12));
  assert.match(rows[0].source, /Ti_pv/);
  assert.deepEqual(potcarSegments(null), [], 'no plan means no rows');
});

test('a colliding variant is shown by the key that selected it, with its date', () => {
  // `O_GW` (28Sep2005) and `O_GW_new` (19Mar2012) share the TITEL `O_GW`, so the
  // TITEL alone would not say which release a build used.
  const rows = potcarSegments(plan({
    segments: [
      { element: 'O', key: 'O_GW', variant: 'GW', titel: 'O_GW', date: '28Sep2005', zval: 6, enmax: 400, source: 'D:/pot/O_GW/POTCAR', sha256: 'd'.repeat(64) },
      { element: 'O', key: 'O_GW_new', variant: 'GW', titel: 'O_GW', date: '19Mar2012', zval: 6, enmax: 400, source: 'D:/pot/O_GW_new/POTCAR', sha256: 'e'.repeat(64) },
    ],
  }));
  assert.deepEqual(rows.map((row) => row.label), ['O_GW', 'O_GW_new'], 'the folder key distinguishes the two releases');
  assert.deepEqual(rows.map((row) => row.date), ['28Sep2005', '19Mar2012']);
  assert.deepEqual(rows.map((row) => row.titel), ['O_GW', 'O_GW'], 'both really are TITEL O_GW');
});

test('the plan lines name the set, version, order, ENMAX and target state', () => {
  const lines = potcarPlanLines(plan());
  const text = lines.join('\n');
  assert.match(text, /potpaw_PBE\.54（版本 5\.4）/);
  assert.match(text, /物种顺序：Ti_pv \+ O（2 段，按 POSCAR 顺序）/);
  assert.match(text, /最大 ENMAX：400 eV/);
  assert.match(text, new RegExp(`组合哈希：${'c'.repeat(64)}`));
  assert.match(text, /目标 POTCAR：目标不存在，确认后新建/);
  assert.equal(potcarPlanLines(null).length, 0);
  assert.equal(potcarPlanLines(undefined).length, 0);
});

test('a failed or incomplete plan reports the actionable facts, not a success', () => {
  const failed = potcarPlanLines(plan({
    segments: [], hash: '', maxEnmax: null, targetState: undefined,
    error: '缺少势文件：N（集合 potpaw_PBE.54 中没有 N）',
    missing: ['N'],
    needsChoice: [{ element: 'Ti', variants: ['', 'pv'] }],
  }));
  const text = failed.join('\n');
  assert.match(text, /组装失败：缺少势文件/);
  assert.match(text, /缺少元素：N（不会自动混用别的集合）/);
  assert.match(text, /需要确认变体：Ti（默认、pv）/);
  assert.doesNotMatch(text, /组合哈希/);
  assert.doesNotMatch(text, /目标 POTCAR/);
  assert.equal(potcarAssemblyTitle(null), '未选择势库集合');
});

test('the chat card names the assembled set and order, once per distinct assembly', () => {
  assert.equal(potcarAssemblyClause(plan()), 'POTCAR 组装 potpaw_PBE.54（版本 5.4）：Ti_pv + O');
  assert.equal(potcarAssemblyClause(null), '', 'no plan, no clause');
  assert.equal(
    potcarAssemblyClause(plan({ segments: [], hash: '', error: '缺少势文件' })),
    'POTCAR 组装 potpaw_PBE.54（版本 5.4）',
    'a failed assembly still names the set it tried',
  );

  const same = { potcarPlan: plan() };
  assert.equal(potcarAssemblyHint([same, { potcarPlan: plan() }]), 'POTCAR 组装 potpaw_PBE.54（版本 5.4）：Ti_pv + O', 'a shared choice is stated once');
  const other = { potcarPlan: plan({ collectionId: 'potpaw_GGA', collectionName: 'potpaw_GGA', version: '' }) };
  assert.match(potcarAssemblyHint([same, other]), /potpaw_PBE\.54.* · .*potpaw_GGA/, 'a mixed batch keeps both sets visible');
  assert.equal(potcarAssemblyHint([{ potcarPlan: undefined }, {}]), '', 'an explicit POTCAR batch has no assembly clause');
  assert.equal(potcarAssemblyHint(null), '');
});
