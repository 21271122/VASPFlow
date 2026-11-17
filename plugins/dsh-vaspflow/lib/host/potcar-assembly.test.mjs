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
export function syntheticPotcar({ functional = 'PAW_PBE', titel = 'Ti', zval = 12, enmax = 274.729, date = '06Sep2000', lexch = 'PE', body = [] } = {}) {
  const element = titel.split('_')[0];
  return [
    `  ${functional} ${titel} ${date}`,
    '   11.0000000000000',
    ' parameters from PSCTR are:',
    `   VRHFIN =${element}: d3 s2 p0`,
    `   LEXCH  = ${lexch}`,
    `   TITEL  = ${functional} ${titel} ${date}`,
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

// ---- real `potpaw_PBE.54` shapes -------------------------------------------
// These four cases are what the shipped set actually contains and what broke the
// first indexer: underscore variants, same-TITEL releases, all-electron folders,
// a stray functional, and legacy `.Z` archives.

test('underscore variants are indexed, not reported as bad folder names', () => {
  const root = tempRoot();
  const collection = writeCollection(root, 'set', {
    Ti: { titel: 'Ti' },
    Ti_pv: { titel: 'Ti_pv', zval: 10 },
    Ag_sv_GW: { titel: 'Ag_sv_GW' },
    'At_d_GW': { titel: 'At_d_GW' },
    C_GW_new: { titel: 'C_GW_new' },
  });
  clearPotcarCache();
  const index = indexCollection(collection);

  assert.deepEqual(index.errors, [], 'a suffix with underscores is a valid variant, not an error');
  assert.deepEqual(Object.keys(index.elements).sort(), ['Ag', 'At', 'C', 'Ti']);
  assert.deepEqual(index.elements.Ag.map((candidate) => candidate.variant), ['sv_GW']);
  assert.deepEqual(index.elements.C.map((candidate) => candidate.variant), ['GW_new']);
  assert.deepEqual(index.elements.Ti.map((candidate) => candidate.variant), ['', 'pv'], 'the plain variant still sorts first');
});

test('two releases sharing one TITEL are both selectable and never guessed', () => {
  // `potpaw_PBE.54` ships `O_GW` (28Sep2005) and `O_GW_new` (19Mar2012); both
  // files carry TITEL `PAW_PBE O_GW`, so the variant name alone is ambiguous.
  const root = tempRoot();
  const collection = writeCollection(root, 'set', {
    O: { titel: 'O', zval: 6 },
    O_GW: { titel: 'O_GW', date: '28Sep2005' },
    O_GW_new: { titel: 'O_GW', date: '19Mar2012' },
  });
  clearPotcarCache();
  const index = indexCollection(collection);
  const keys = index.elements.O.map((candidate) => candidate.key);
  assert.deepEqual(keys, ['', 'O_GW', 'O_GW_new'], 'a colliding variant is keyed by its folder');
  assert.deepEqual(index.elements.O.filter((candidate) => candidate.collides).map((candidate) => candidate.date), ['28Sep2005', '19Mar2012']);
  assert.equal(index.collisions.length, 2, 'both colliding candidates are reported');

  const indexed = collectionIndex(collection);
  // Asking for the bare variant name must not silently pick one of them.
  const ambiguous = planPotcarAssembly({ species: ['O'], collection: indexed, variants: { O: 'GW' } });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.errors.join(''), /需要确认变体/);
  assert.deepEqual(
    ambiguous.ambiguous[0].options.map((option) => option.key),
    ['O_GW', 'O_GW_new'],
    'both releases are offered by their folder key',
  );
  assert.match(ambiguous.ambiguous[0].options.map((option) => option.label).join(''), /28Sep2005.*19Mar2012/, 'the release dates are shown so the choice is informed');

  // The explicit folder key selects exactly that release.
  const older = planPotcarAssembly({ species: ['O'], collection: indexed, variants: { O: 'O_GW' } });
  assert.equal(older.ok, true, older.errors.join('；'));
  assert.equal(older.segments[0].key, 'O_GW');
  const newer = planPotcarAssembly({ species: ['O'], collection: indexed, variants: { O: 'O_GW_new' } });
  assert.equal(newer.ok, true, newer.errors.join('；'));
  assert.equal(newer.segments[0].key, 'O_GW_new');
  assert.notEqual(older.segments[0].source, newer.segments[0].source, 'the two releases are different files');

  // The default (bare) potential is still found without a decision.
  const plain = planPotcarAssembly({ species: ['O'], collection: indexed });
  assert.equal(plain.ok, true, plain.errors.join('；'));
  assert.equal(plain.segments[0].variant, '');
});

test('a special folder that claims the bare TITEL cannot shadow the element default', () => {
  // `He` and `He_AE` both carry TITEL `PAW_PBE He 05Jan2001`; only ENMAX and the
  // folder tell them apart. The folder named like the element is the default, so
  // a plain structure keeps working, while the special one stays reachable by
  // name instead of being silently preferred.
  const root = tempRoot();
  const collection = writeCollection(root, 'set', {
    He: { titel: 'He', date: '05Jan2001', enmax: 478.896 },
    He_AE: { titel: 'He', date: '05Jan2001', enmax: 2135.871 },
  });
  clearPotcarCache();
  const index = indexCollection(collection);
  assert.deepEqual(index.elements.He.map((candidate) => candidate.key), ['He', 'He_AE']);

  const plain = planPotcarAssembly({ species: ['He'], collection: collectionIndex(collection) });
  assert.equal(plain.ok, true, plain.errors.join('；'));
  assert.match(plain.segments[0].source, /[\\/]He[\\/]POTCAR$/, 'the canonical folder is the default');
  assert.equal(plain.segments[0].enmax, 478.896);

  const special = planPotcarAssembly({ species: ['He'], collection: collectionIndex(collection), variants: { He: 'He_AE' } });
  assert.equal(special.ok, true, special.errors.join('；'));
  assert.match(special.segments[0].source, /He_AE/);
  assert.equal(special.segments[0].enmax, 2135.871, 'the all-electron potential is only used when asked for');
});

test('fractional-charge hydrogen is a variant of H, not an element named H.25', () => {
  // `potpaw_PBE.54` ships `H.25`, `H.5`, `H1.25` … as PAW_PBE potentials whose
  // TITEL keeps the fraction in the name. A POSCAR says `H`, so they must land
  // under H with the fraction as the variant; otherwise they can never be used.
  const root = tempRoot();
  const collection = writeCollection(root, 'set', {
    H: { titel: 'H' },
    'H.25': { titel: 'H.25' },
    'H1.25': { titel: 'H1.25' },
    'H_GW': { titel: 'H_GW' },
  });
  clearPotcarCache();
  const index = indexCollection(collection);

  assert.deepEqual(Object.keys(index.elements), ['H'], 'no fake element named H.25');
  assert.deepEqual(
    index.elements.H.map((candidate) => candidate.variant),
    ['', '.25', '1.25', 'GW'],
    'the leading symbol is the element; the rest is the variant',
  );
  assert.deepEqual(index.elements.H.map((candidate) => candidate.folder), ['H', 'H.25', 'H1.25', 'H_GW']);

  // A plain POSCAR `H` still resolves to the ordinary potential.
  const plain = planPotcarAssembly({ species: ['H'], collection: collectionIndex(collection) });
  assert.equal(plain.ok, true, plain.errors.join('；'));
  assert.equal(plain.segments[0].variant, '');

  // Asking for the fraction selects that potential, by variant or by folder.
  const fraction = planPotcarAssembly({ species: ['H'], collection: collectionIndex(collection), variants: { H: '.25' } });
  assert.equal(fraction.ok, true, fraction.errors.join('；'));
  assert.match(fraction.segments[0].source, /H\.25/);
  const byFolder = planPotcarAssembly({ species: ['H'], collection: collectionIndex(collection), variants: { H: 'H1.25' } });
  assert.equal(byFolder.ok, true, byFolder.errors.join('；'));
  assert.match(byFolder.segments[0].source, /H1\.25/);
});

test('a potential with no TITEL is reported with its first line, not silently dropped', () => {
  // The all-electron `H_AE` starts with `H  1/r potential` and has no TITEL.
  const root = tempRoot();
  const collection = join(root, 'set');
  fs.mkdirSync(join(collection, 'H'), { recursive: true });
  fs.writeFileSync(join(collection, 'H', 'POTCAR'), syntheticPotcar({ titel: 'H' }), 'utf8');
  fs.mkdirSync(join(collection, 'H_AE'), { recursive: true });
  fs.writeFileSync(join(collection, 'H_AE', 'POTCAR'), '  H  1/r potential\n  1.00000000000000000\n  parameters from PSCTR are:\n', 'utf8');
  clearPotcarCache();

  const index = indexCollection(collection);
  assert.equal(index.errors.length, 1);
  assert.match(index.errors[0], /H_AE/);
  assert.match(index.errors[0], /缺少可识别的 TITEL/);
  assert.match(index.errors[0], /1\/r potential/, 'the first line is quoted so the user can tell what the file is');
  assert.deepEqual(Object.keys(index.elements), ['H'], 'the unparseable file does not invent an element');
});
test('the shipped POTCAR/{GGA,LDA,PBE} layout yields one collection per set', () => {
  // `potpaw_*.tar.gz` unpacks as `POTCAR/<set>/<element>/POTCAR`, sometimes with
  // a wrapper directory that holds only the set (`GGA/PAW_GGA_PW91/...`). A
  // wrapper must not become a one-element "collection" named after its child.
  const root = tempRoot();
  writeCollection(root, 'PBE', { Ti: { titel: 'Ti' }, O: { titel: 'O' } });
  writeCollection(root, 'LDA', { Ti: { titel: 'Ti' } });
  writeCollection(join(root, 'GGA'), 'PAW_GGA_PW91', { Ti: { titel: 'Ti', functional: 'PAW_GGA' } });
  clearPotcarCache();

  const scan = scanPotcarLibrary(root);
  assert.deepEqual(
    scan.collections.map((collection) => collection.id).sort(),
    ['GGA/PAW_GGA_PW91', 'LDA', 'PBE'],
    'the wrapper is unwrapped and each real set is one collection',
  );
  const gga = scan.collections.find((collection) => collection.name === 'PAW_GGA_PW91');
  assert.equal(gga.elementCount, 1, 'the GGA set is indexed by its elements, not by its wrapper');
  assert.equal(scan.collections.find((collection) => collection.name === 'PBE').elementCount, 2);

  // Pointing straight at one set keeps working.
  clearPotcarCache();
  const single = scanPotcarLibrary(join(root, 'PBE'));
  assert.deepEqual(single.collections.map((collection) => collection.id), ['PBE']);
});

test('a real functional difference is flagged; a label-only difference is not', () => {
  // `potpaw_PBE.54` ships `Ru_sv` labelled PAW_GGA whose LEXCH is PE, i.e. it is
  // a PBE potential under an old name. Warning "mixed functionals" there would be
  // false, so the comparison uses LEXCH and the label difference is a separate,
  // milder note.
  const root = tempRoot();
  writeCollection(root, 'set', {
    Ru: { titel: 'Ru', functional: 'PAW_PBE', lexch: 'PE' },
    Ru_sv: { titel: 'Ru_sv', functional: 'PAW_GGA', lexch: 'PE' },
    O: { titel: 'O', functional: 'PAW_PBE', lexch: 'PE' },
  });
  clearPotcarCache();
  const same = scanPotcarLibrary(root).collections[0];
  assert.deepEqual(same.functionalOutliers, [], 'identical LEXCH is not a functional mix');
  assert.deepEqual(same.labelOutliers.map((row) => row.folder), ['Ru_sv'], 'the label difference is still named');
  assert.equal(same.labelOutliers[0].lexch, 'PE');
  assert.equal(same.functional, 'PAW_PBE', 'the set is described by its real functional, not as 混合');

  // A genuine difference in LEXCH stays a hard warning. Two PE datasets against
  // one CA dataset so "majority" is unambiguous.
  const other = tempRoot();
  writeCollection(other, 'set', {
    Ru: { titel: 'Ru', functional: 'PAW_PBE', lexch: 'PE' },
    H: { titel: 'H', functional: 'PAW_PBE', lexch: 'PE' },
    O: { titel: 'O', functional: 'PAW_PBE', lexch: 'CA' },
  });
  clearPotcarCache();
  const mixed = scanPotcarLibrary(other).collections[0];
  assert.deepEqual(mixed.functionalOutliers.map((row) => row.folder), ['O']);
  assert.equal(mixed.functionalOutliers[0].majority, 'PE');
  assert.equal(mixed.functional, '混合');
  const summary = summarizeLibrary(scanPotcarLibrary(other));
  assert.deepEqual(summary.collections[0].functionalOutliers.map((row) => row.folder), ['O']);
});

test('a legacy POTCAR.Z folder is reported as needing decompression, not silently skipped', () => {
  const root = tempRoot();
  const collection = writeCollection(root, 'set', { O: { titel: 'O' } });
  fs.mkdirSync(join(collection, 'Ac'), { recursive: true });
  fs.writeFileSync(join(collection, 'Ac', 'POTCAR.Z'), Buffer.from([0x1f, 0x9d, 0x00]), 'binary');
  clearPotcarCache();

  const index = indexCollection(collection);
  assert.deepEqual(index.legacy, ['Ac'], 'the folder is named so the user can decompress it');
  assert.deepEqual(index.errors, [], 'a legacy archive is not a parse error');
  const summary = summarizeLibrary(scanPotcarLibrary(root));
  assert.deepEqual(summary.collections[0].legacy, ['Ac']);
});

test('the date is part of a dataset identity, so a swapped release is caught', () => {
  const root = tempRoot();
  const collection = writeCollection(root, 'set', {
    O: { titel: 'O', zval: 6 },
    O_GW: { titel: 'O_GW', date: '28Sep2005' },
  });
  clearPotcarCache();
  const plan = planPotcarAssembly({ species: ['O'], collection: collectionIndex(collection), variants: { O: 'O_GW' } });
  assert.equal(plan.ok, true, plan.errors.join('；'));
  assert.equal(plan.segments[0].date, '28Sep2005');

  // Overwrite the file with another release of the same TITEL after planning.
  fs.writeFileSync(join(collection, 'O_GW', 'POTCAR'), syntheticPotcar({ titel: 'O_GW', date: '19Mar2012' }), 'utf8');
  clearPotcarCache();
  const stale = assemblePotcar(plan);
  assert.equal(stale.ok, false, 'a release swap must not be assembled as if nothing changed');
  assert.match(stale.errors.join(''), /发布版本|不一致/);
});
