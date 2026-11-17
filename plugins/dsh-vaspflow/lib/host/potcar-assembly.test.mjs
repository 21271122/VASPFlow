/**
 * POTCAR library index and assembler (施工清单 P1/P2/P4/P5).
 *
 * Every fixture is synthetic: the release never ships real pseudopotential
 * data, and these tests must not depend on the user's local library.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import {
  splitPotcarDatasets,
  indexCollection,
  scanPotcarLibrary,
  summarizeLibrary,
  clearPotcarCache,
} from './potcar-library.js';
import {
  planPotcarAssembly,
  assemblePotcar,
  summarizePotcarPlan,
  comparePotcarTarget,
  writePotcarAtomic,
} from './potcar-builder.js';

/** One synthetic POTCAR dataset, in the real file's header/terminator shape. */
export function syntheticPotcar({ functional = 'PAW_PBE', titel = 'Ti', zval = 12, enmax = 274.729, body = [] } = {}) {
  const element = titel.split('_')[0];
  return [
    `  ${functional} ${titel} 06Sep2000`,
    '   11.0000000000000',
    ' parameters from PSCTR are:',
    `   VRHFIN =${element}: d3 s2 p0`,
    '   LEXCH  = PE',
    `   TITEL  = ${functional} ${titel} 06Sep2000`,
    '   POMASS =  47.880; ZVAL   =  ' + Number(zval).toFixed(3) + '    mass and valenz',
    ...body,
    `   ENMAX  =  ${Number(enmax).toFixed(3)}; ENMIN  =  ${(enmax * 0.75).toFixed(3)} eV`,
    '   RCORE  =   2.200',
    ' End of Dataset',
    '',
  ].join('\n');
}

function tempRoot() {
  return fs.mkdtempSync(join(os.tmpdir(), 'vaspflow-potcar-'));
}

function writeCollection(root, name, elements) {
  const collection = join(root, name);
  for (const [folder, spec] of Object.entries(elements)) {
    fs.mkdirSync(join(collection, folder), { recursive: true });
    const text = syntheticPotcar(spec);
    if (spec.gzip) fs.writeFileSync(join(collection, folder, 'POTCAR.gz'), gzipSync(Buffer.from(text, 'utf8')));
    else fs.writeFileSync(join(collection, folder, 'POTCAR'), text, 'utf8');
  }
  return collection;
}

function collectionIndex(collectionPath) {
  const index = indexCollection(collectionPath);
  return { id: nameOf(collectionPath), name: nameOf(collectionPath), path: collectionPath, elements: index.elements, mismatches: index.mismatches, errors: index.errors };
}

function nameOf(path) {
  return path.split(/[\\/]+/).pop();
}

test('a dataset ends at its own End of Dataset marker', () => {
  const single = syntheticPotcar({ titel: 'O' });
  const parsed = splitPotcarDatasets(Buffer.from(single, 'utf8'));
  assert.equal(parsed.error, null);
  assert.equal(parsed.datasets.length, 1);
  assert.equal(parsed.datasets[0].symbol, 'O');
  assert.equal(parsed.datasets[0].variant, '');
  assert.equal(parsed.datasets[0].functional, 'PAW_PBE');
  assert.equal(parsed.datasets[0].zval, 12, 'ZVAL is read from the header');
  assert.equal(parsed.datasets[0].enmax, 274.729);
  assert.equal(parsed.datasets[0].bytes.toString('utf8'), single, 'the dataset keeps the exact source bytes');

  const two = syntheticPotcar({ titel: 'Ti_pv' }) + syntheticPotcar({ titel: 'O' });
  const both = splitPotcarDatasets(Buffer.from(two, 'utf8'));
  assert.equal(both.error, null);
  assert.equal(both.datasets.length, 2);
  assert.deepEqual(both.datasets.map((dataset) => dataset.titel), ['Ti_pv', 'O']);
  assert.equal(both.datasets[0].variant, 'pv');

  const truncated = syntheticPotcar({ titel: 'Ti' }).replace(' End of Dataset\n', '');
  const broken = splitPotcarDatasets(Buffer.from(truncated, 'utf8'));
  assert.equal(broken.datasets.length, 0);
  assert.match(broken.error, /End of Dataset/);

  const trailing = syntheticPotcar({ titel: 'Ti' }) + 'garbage after the last dataset\n';
  const extra = splitPotcarDatasets(Buffer.from(trailing, 'utf8'));
  assert.equal(extra.datasets.length, 1, 'the complete dataset is still recognized');
  assert.match(extra.error, /End of Dataset/, 'a non-blank tail is reported as an unterminated dataset');
});

test('the file decides the element and variant; a mismatched folder is reported', () => {
  const root = tempRoot();
  const collection = join(root, 'set');
  fs.mkdirSync(join(collection, 'Ti'), { recursive: true });
  fs.writeFileSync(join(collection, 'Ti', 'POTCAR'), syntheticPotcar({ titel: 'Ti_pv' }), 'utf8');
  fs.mkdirSync(join(collection, 'O'), { recursive: true });
  fs.writeFileSync(join(collection, 'O', 'POTCAR'), syntheticPotcar({ titel: 'O', zval: 6, enmax: 400 }), 'utf8');
  fs.mkdirSync(join(collection, 'docs'), { recursive: true });
  fs.writeFileSync(join(collection, 'docs', 'README'), 'not a potential', 'utf8');
  clearPotcarCache();

  const index = indexCollection(collection);
  assert.deepEqual(Object.keys(index.elements).sort(), ['O', 'Ti']);
  assert.equal(index.elements.Ti[0].titel, 'Ti_pv');
  assert.equal(index.elements.Ti[0].variant, 'pv');
  assert.equal(index.mismatches.length, 1, 'folder Ti holding the Ti_pv TITEL must be reported');
  assert.equal(index.mismatches[0].symbol, 'Ti');
  assert.equal(index.elements.O[0].zval, 6);
  assert.equal(index.elements.O[0].enmax, 400);
  assert.deepEqual(index.errors, [], 'a non-element directory is ignored, not an error');
});

test('a library root may be one collection or several, plain or gzipped', () => {
  const root = tempRoot();
  writeCollection(root, 'potpaw_PBE.54', {
    Ti: { titel: 'Ti' },
    Ti_pv: { titel: 'Ti_pv', gzip: true },
    O: { titel: 'O', zval: 6, enmax: 400 },
  });
  writeCollection(root, 'potpaw_GGA', { Ti: { titel: 'Ti', functional: 'PAW_GGA' } });
  clearPotcarCache();

  const scan = scanPotcarLibrary(root);
  assert.deepEqual(scan.errors, []);
  assert.deepEqual(scan.collections.map((collection) => collection.name).sort(), ['potpaw_GGA', 'potpaw_PBE.54']);
  const pbe = scan.collections.find((collection) => collection.name === 'potpaw_PBE.54');
  assert.deepEqual(Object.keys(pbe.elements).sort(), ['O', 'Ti']);
  assert.deepEqual(pbe.elements.Ti.map((candidate) => candidate.variant), ['', 'pv'], 'bare variant first');
  assert.equal(pbe.elements.Ti[1].compressed, true, '.gz sources are listed as compressed');
  assert.equal(pbe.functional, 'PAW_PBE');

  const summary = summarizeLibrary(scan);
  assert.equal(JSON.stringify(summary).includes('End of Dataset'), false, 'the summary never carries file contents');
  assert.equal(summary.collections.find((collection) => collection.name === 'potpaw_PBE.54').elements.Ti.length, 2);

  // A root that is itself a collection.
  const direct = tempRoot();
  const only = writeCollection(direct, 'one', { O: { titel: 'O' } });
  clearPotcarCache();
  const directScan = scanPotcarLibrary(only);
  assert.equal(directScan.collections.length, 1, 'a collection root is indexed directly');
  assert.equal(directScan.collections[0].name, 'one');
});

test('assembly follows POSCAR species groups, duplicates included', () => {
  const root = tempRoot();
  const collectionPath = writeCollection(root, 'set', {
    Ti: { titel: 'Ti' },
    O: { titel: 'O', zval: 6, enmax: 400 },
  });
  clearPotcarCache();
  const collection = collectionIndex(collectionPath);

  const plan = planPotcarAssembly({ species: ['Ti', 'O', 'Ti'], collection });
  assert.equal(plan.ok, true, plan.errors.join('；'));
  assert.deepEqual(plan.segments.map((segment) => segment.element), ['Ti', 'O', 'Ti'], 'repeat groups are NOT deduplicated');

  const assembly = assemblePotcar(plan);
  assert.equal(assembly.ok, true, assembly.errors.join('；'));
  assert.equal(assembly.maxEnmax, 400, 'the largest ENMAX of the segments is reported');

  const expected = Buffer.concat([
    fs.readFileSync(join(collectionPath, 'Ti', 'POTCAR')),
    fs.readFileSync(join(collectionPath, 'O', 'POTCAR')),
    fs.readFileSync(join(collectionPath, 'Ti', 'POTCAR')),
  ]);
  assert.ok(assembly.buffer.equals(expected), 'the output bytes are exactly the concatenated datasets');
  assert.equal(assembly.segments.length, 3);
  assert.equal(assembly.segments[0].sha256.length, 64);
  assert.equal(assembly.hash.length, 64);
});

test('a variant has to be chosen once and is then reused for the same element', () => {
  const root = tempRoot();
  const collectionPath = writeCollection(root, 'set', {
    Ti: { titel: 'Ti' },
    Ti_pv: { titel: 'Ti_pv', zval: 10 },
    'Ti_sv': { titel: 'Ti_sv', zval: 8 },
    O: { titel: 'O', zval: 6 },
  });
  clearPotcarCache();
  const collection = collectionIndex(collectionPath);

  const bare = planPotcarAssembly({ species: ['Ti', 'O'], collection });
  assert.equal(bare.ok, true, 'the bare element wins when the set has it');

  const explicitRoot = tempRoot();
  const onlyVariants = writeCollection(explicitRoot, 'set', {
    Ti_pv: { titel: 'Ti_pv' },
    'Ti_sv': { titel: 'Ti_sv' },
  });
  clearPotcarCache();
  const variantsOnly = collectionIndex(onlyVariants);

  const ambiguous = planPotcarAssembly({ species: ['Ti', 'Ti', 'Ti'], collection: variantsOnly });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.segments.length, 0);
  assert.equal(ambiguous.ambiguous.length, 1, 'one consolidated request per element, not per group');
  assert.deepEqual(ambiguous.ambiguous[0].variants, ['pv', 'sv']);

  const chosen = planPotcarAssembly({ species: ['Ti', 'Ti'], collection: variantsOnly, variants: { Ti: 'pv' } });
  assert.equal(chosen.ok, true, chosen.errors.join('；'));
  assert.deepEqual(chosen.segments.map((segment) => segment.variant), ['pv', 'pv'], 'the confirmed mapping applies to every group');

  const unknown = planPotcarAssembly({ species: ['Ti'], collection: variantsOnly, variants: { Ti: 'xx' } });
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors.join(''), /没有变体 "xx"/);
});

test('a missing element fails the plan; nothing is assembled or written', () => {
  const root = tempRoot();
  const collectionPath = writeCollection(root, 'set', { Ti: { titel: 'Ti' } });
  clearPotcarCache();
  const collection = collectionIndex(collectionPath);

  const plan = planPotcarAssembly({ species: ['Ti', 'N'], collection });
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.missing.map((entry) => entry.element), ['N']);
  assert.match(plan.errors.join(''), /缺少势文件/);
  const assembly = assemblePotcar(plan);
  assert.equal(assembly.ok, false);
  assert.equal(assembly.buffer, null);
  assert.equal(assembly.hash, '');

  const noCollection = planPotcarAssembly({ species: ['Ti'], collection: null });
  assert.equal(noCollection.ok, false);
  assert.match(noCollection.errors.join(''), /没有可用的势库集合/);

  const noSpecies = planPotcarAssembly({ species: [], collection });
  assert.equal(noSpecies.ok, false);
  assert.match(noSpecies.errors.join(''), /没有物种组/);
});

test('a corrupted or changed source never produces a successful POTCAR', () => {
  const root = tempRoot();
  const collectionPath = writeCollection(root, 'set', {
    Ti: { titel: 'Ti' },
    O: { titel: 'O' },
  });
  clearPotcarCache();
  const collection = collectionIndex(collectionPath);
  const plan = planPotcarAssembly({ species: ['Ti', 'O'], collection });
  assert.equal(plan.ok, true);

  // Corrupt the second source after planning: assembly must refuse it.
  fs.writeFileSync(join(collectionPath, 'O', 'POTCAR'), syntheticPotcar({ titel: 'O' }).replace(' End of Dataset\n', ''), 'utf8');
  clearPotcarCache();
  const broken = assemblePotcar(plan);
  assert.equal(broken.ok, false);
  assert.equal(broken.buffer, null);
  assert.match(broken.errors.join(''), /End of Dataset/);

  // A source swapped for another element is rejected on the symbol check.
  fs.writeFileSync(join(collectionPath, 'O', 'POTCAR'), syntheticPotcar({ titel: 'N' }), 'utf8');
  clearPotcarCache();
  const swapped = assemblePotcar(plan);
  assert.equal(swapped.ok, false);
  assert.match(swapped.errors.join(''), /没有 TITEL=O/);

  // The first task's bytes are untouched by these failures.
  assert.equal(fs.existsSync(join(collectionPath, 'O', 'POTCAR.vaspflow')), false);
});

test('a gap is reported, and another set holding the element is not mixed in', () => {
  const root = tempRoot();
  const pbe = collectionIndex(writeCollection(root, 'pbe', { Ti: { titel: 'Ti' } }));
  const gga = collectionIndex(writeCollection(root, 'gga', { Ti: { titel: 'Ti', functional: 'PAW_GGA' }, N: { titel: 'N' } }));
  clearPotcarCache();

  const plan = planPotcarAssembly({ species: ['Ti', 'N'], collection: pbe, otherCollections: [gga] });
  assert.equal(plan.ok, false, 'the missing element still fails the build');
  assert.deepEqual(plan.missing.map((entry) => entry.element), ['N']);
  assert.match(plan.warnings.join(''), /集合 gga 中存在/, 'the user is told where the element exists');
  assert.match(plan.warnings.join(''), /不会自动混用/, 'and that no set is mixed in silently');
  assert.equal(assemblePotcar(plan).ok, false, 'a mixed set is never assembled');
});

test('the preview summary carries metadata and hashes, never the potential bytes', () => {
  const root = tempRoot();
  const collectionPath = writeCollection(root, 'set', { Ti: { titel: 'Ti' }, O: { titel: 'O', zval: 6, enmax: 400 } });
  clearPotcarCache();
  const collection = { ...collectionIndex(collectionPath), id: 'set', libraryId: 'lib' };
  const plan = planPotcarAssembly({ species: ['Ti', 'O'], collection });
  const assembly = assemblePotcar(plan);
  const summary = summarizePotcarPlan(plan, assembly, { targetState: 'absent' });

  assert.equal(summary.segments.length, 2);
  for (const segment of summary.segments) {
    assert.equal(typeof segment.titel, 'string');
    assert.equal(typeof segment.zval, 'number');
    assert.equal(typeof segment.enmax, 'number');
    assert.equal(typeof segment.sha256, 'string');
    assert.equal(typeof segment.source, 'string');
    assert.equal('bytes' in segment && Buffer.isBuffer(segment.bytes), false);
  }
  assert.equal(summary.hash, assembly.hash);
  assert.equal(summary.maxEnmax, 400);
  assert.equal(summary.targetState, 'absent');
  assert.equal(JSON.stringify(summary).includes('End of Dataset'), false);
});

test('target comparison and atomic replace', () => {
  const root = tempRoot();
  const target = join(root, 'task', 'POTCAR');
  const buffer = Buffer.from(syntheticPotcar({ titel: 'Ti' }), 'utf8');

  assert.equal(comparePotcarTarget(target, buffer), 'absent');

  const result = writePotcarAtomic(target, buffer);
  assert.equal(result.wrote, true);
  assert.equal(result.bytes, buffer.length);
  assert.ok(fs.readFileSync(target).equals(buffer), 'the target holds exactly the assembled bytes');
  assert.equal(comparePotcarTarget(target, buffer), 'same');
  assert.equal(comparePotcarTarget(target, Buffer.from('other', 'utf8')), 'different');
  assert.deepEqual(fs.readdirSync(join(root, 'task')).sort(), ['POTCAR'], 'no temporary file is left behind');

  // A failing replace must keep the previous target and clean up its temp file.
  const blockedDir = join(root, 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.mkdirSync(join(blockedDir, 'POTCAR'), { recursive: true });
  assert.throws(() => writePotcarAtomic(join(blockedDir, 'POTCAR'), buffer));
  assert.deepEqual(fs.readdirSync(blockedDir).filter((name) => name.startsWith('.')), [], 'the temporary file is removed after a failure');
  assert.deepEqual(fs.readdirSync(blockedDir), ['POTCAR'], 'the blocking directory is left exactly as it was');
  assert.ok(fs.readFileSync(target).equals(buffer), 'another task target is unaffected');
});
