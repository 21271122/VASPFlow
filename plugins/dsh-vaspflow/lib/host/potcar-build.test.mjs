/**
 * POTCAR auto-assembly through the real build plan flow (施工清单 P2/P3/P5/C1).
 *
 * Drives `apply`, the settings/library routes and the real `vasp_build_inputs`
 * tool against synthetic potentials: preview must not write, confirmation must
 * write exactly the concatenated datasets, and a changed library file must
 * invalidate the preview instead of writing bytes nobody saw.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';

function syntheticPotcar({ functional = 'PAW_PBE', titel = 'Ti', zval = 12, enmax = 274.729 } = {}) {
  const element = titel.split('_')[0];
  return [
    `  ${functional} ${titel} 06Sep2000`,
    '   11.0000000000000',
    ' parameters from PSCTR are:',
    `   VRHFIN =${element}: d3 s2 p0`,
    `   TITEL  = ${functional} ${titel} 06Sep2000`,
    `   POMASS =  47.880; ZVAL   =  ${Number(zval).toFixed(3)}    mass and valenz`,
    `   ENMAX  =  ${Number(enmax).toFixed(3)}; ENMIN  =  ${(enmax * 0.75).toFixed(3)} eV`,
    ' End of Dataset',
    '',
  ].join('\n');
}

function makeFakeCtx() {
  const exact = new Map();
  const prefixes = new Map();
  const registered = [];
  const services = new Map();
  const tools = { register(def) { registered.push(def); return () => {}; } };
  const match = (pathname) => {
    const hit = exact.get(pathname);
    if (hit !== undefined) return hit;
    let best;
    for (const [prefix, route] of prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue;
      if (best === undefined || prefix.length > best.path.length) best = route;
    }
    return best;
  };
  const webServer = {
    register(route) {
      (route.kind === 'exact' ? exact : prefixes).set(route.path, route);
      routes.set(route.path, route);
    },
    match,
  };
  const routes = new Map();
  const ctx = {
    get(key) { return key === 'webServer' || key === 'httpServer' ? webServer : undefined; },
    on() {},
    effect(fn) { fn(); return () => {}; },
    provide(key, value) { services.set(key, value); return () => services.delete(key); },
    logger: { info() {}, warn() {}, error() {} },
    tools,
    workingDirectory: { async ensure() { return process.cwd(); } },
    systemPrompt: { context() {} },
  };
  return { ctx, routes, match, registered, services };
}

async function callRoute(matchFn, url, method = 'GET', payload) {
  const pathname = new URL(url, 'http://x').pathname;
  const route = matchFn(pathname);
  assert.ok(route !== undefined, `no route matched ${pathname}`);
  let body = '';
  const res = {
    writeHead(status) { res._status = status; },
    end(chunk) { body += chunk ?? ''; },
  };
  const req = {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (payload !== undefined) yield Buffer.from(JSON.stringify(payload), 'utf8');
    },
  };
  await route.handler(req, res);
  return { status: res._status, body: body ? JSON.parse(body) : undefined };
}

const ORIGINAL_DSH_HOME = process.env.DSH_HOME;
const TEST_DSH_HOME = mkdtempSync(join(tmpdir(), 'vfp-potcar-home-'));
process.env.DSH_HOME = TEST_DSH_HOME;
after(() => {
  if (ORIGINAL_DSH_HOME === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = ORIGINAL_DSH_HOME;
  rmSync(TEST_DSH_HOME, { recursive: true, force: true });
});

/** A library with Ti, Ti_pv and O, plus a project holding POSCAR/INCAR/KPOINTS. */
function makeFixture({ autoAssemble = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vfp-potcar-build-'));
  const library = join(root, 'library', 'potpaw_PBE.54');
  for (const [folder, spec] of Object.entries({ Ti: { titel: 'Ti' }, Ti_pv: { titel: 'Ti_pv', zval: 10 }, O: { titel: 'O', zval: 6, enmax: 400 } })) {
    mkdirSync(join(library, folder), { recursive: true });
    writeFileSync(join(library, folder, 'POTCAR'), syntheticPotcar(spec), 'utf8');
  }
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'POSCAR'), 'TiO\n1\n3 0 0\n0 3 0\n0 0 20\nTi O\n1 1\nDirect\n0 0 0\n0 0 2\n', 'utf8');
  writeFileSync(join(project, 'INCAR'), 'SYSTEM = tio\nIBRION = 2\nNSW = 10\n', 'utf8');
  writeFileSync(join(project, 'KPOINTS'), 'Gamma\n0\nGamma\n1 1 1\n0 0 0\n', 'utf8');
  return { root, library, project, autoAssemble };
}

const { ctx, match, registered, services } = makeFakeCtx();
apply(ctx, {});
services.get('vaspflowTools').register(ctx);
const builder = registered.find((tool) => tool.name === 'vasp_build_inputs');

async function configure(fixture, patch = {}) {
  const response = await callRoute(match, '/plugins/dsh-vaspflow/potcar/settings', 'POST', {
    libraryId: 'local-test',
    root: join(fixture.root, 'library'),
    collections: [{ id: 'potpaw_PBE.54', name: 'potpaw_PBE.54', version: '5.4' }],
    defaultCollectionId: 'potpaw_PBE.54',
    autoAssemble: fixture.autoAssemble,
    ...patch,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

test('the settings route indexes a synthetic library and keeps the declared version', async () => {
  const fixture = makeFixture();
  const view = await configure(fixture);
  assert.equal(view.settings.root, join(fixture.root, 'library'));
  const collection = view.library.collections.find((entry) => entry.id === 'potpaw_PBE.54');
  assert.ok(collection, JSON.stringify(view.library.errors));
  assert.deepEqual(collection.elements.Ti.map((variant) => variant.variant), ['', 'pv']);
  assert.equal(collection.elements.O[0].enmax, 400);
  const declared = view.settings.collections.find((entry) => entry.id === 'potpaw_PBE.54');
  assert.equal(declared.version, '5.4', 'the user-declared version is kept, not inferred');
});

test('the library route is what the panel opens with: settings, indexed sets and variants', async () => {
  const fixture = makeFixture();
  await configure(fixture);
  const view = await callRoute(match, '/plugins/dsh-vaspflow/potcar/library');
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(view.body.settings.root, join(fixture.root, 'library'));
  assert.equal(view.body.settings.defaultCollectionId, 'potpaw_PBE.54');
  const collection = view.body.library.collections.find((entry) => entry.id === 'potpaw_PBE.54');
  assert.ok(collection, JSON.stringify(view.body));
  assert.deepEqual(
    collection.elements.Ti.map((variant) => variant.variant),
    ['', 'pv'],
    'the panel lists every variant of an element',
  );
  assert.equal(typeof view.body.settingsFile, 'string', 'the dialog can show where the settings live');
  assert.equal(JSON.stringify(view.body).includes('End of Dataset'), false, 'the library view never carries potential bytes');

  const methodNotAllowed = await callRoute(match, '/plugins/dsh-vaspflow/potcar/library', 'POST', {});
  assert.equal(methodNotAllowed.status, 405);
});

test('a preview shows assembly metadata and writes no POTCAR; confirmation writes the exact concatenation', async () => {
  const fixture = makeFixture();
  await configure(fixture);
  const task = { dir: 'run', poscarSrc: 'POSCAR', incarSrc: 'INCAR', kpointsSrc: 'KPOINTS', sdPolicy: 'keep' };
  const preview = await builder.execute({ projectRoot: fixture.project, tasks: [task], potcarRecipe: { variants: { Ti: 'pv' } } }, {});
  assert.equal(preview.error, '', preview.error);
  assert.ok(preview.planId, 'a preview must produce a confirmable plan');
  const row = preview.results[0];
  assert.equal(row.errors.length, 0, row.errors.join('；'));
  assert.equal(row.potcar, 'OK (组装)');
  assert.equal(row.potcarPlan.targetState, 'absent');
  assert.equal(row.potcarPlan.collectionName, 'potpaw_PBE.54');
  assert.equal(row.potcarPlan.version, '5.4');
  assert.deepEqual(row.potcarPlan.segments.map((segment) => segment.titel), ['Ti_pv', 'O']);
  assert.equal(row.potcarPlan.maxEnmax, 400);
  assert.equal(row.potcarPlan.hash.length, 64);
  assert.equal(existsSync(join(fixture.project, 'run', 'POTCAR')), false, 'a preview never writes the target POTCAR');

  const confirmed = await callRoute(match, '/plugins/dsh-vaspflow/build-inputs/confirm', 'POST', {
    planId: preview.planId, revision: preview.revision, selectedIndices: [0],
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.wroteCount, 1);
  const written = readFileSync(join(fixture.project, 'run', 'POTCAR'));
  const expected = Buffer.concat([
    readFileSync(join(fixture.library, 'Ti_pv', 'POTCAR')),
    readFileSync(join(fixture.library, 'O', 'POTCAR')),
  ]);
  assert.ok(written.equals(expected), 'the written POTCAR is the exact concatenation in POSCAR order');
  assert.deepEqual(
    readFileSync(join(fixture.project, 'run', 'POTCAR')).length,
    expected.length,
  );
});

test('an explicit POTCAR plus a recipe is a source conflict, not a silent choice', async () => {
  const fixture = makeFixture();
  await configure(fixture);
  writeFileSync(join(fixture.project, 'POTCAR-file'), syntheticPotcar({ titel: 'Ti' }), 'utf8');
  const preview = await builder.execute({
    projectRoot: fixture.project,
    tasks: [{ dir: 'conflict', poscarSrc: 'POSCAR', incarSrc: 'INCAR', kpointsSrc: 'KPOINTS', potcarSrc: 'POTCAR-file', sdPolicy: 'keep' }],
    potcarRecipe: {},
  }, {});
  assert.equal(preview.error, '');
  assert.match(preview.results[0].errors.join(''), /来源冲突/);
  assert.equal(preview.results[0].potcarPlan, undefined);
  assert.equal(existsSync(join(fixture.project, 'conflict', 'POTCAR')), false);
});

test('a missing element fails the preview and writes nothing', async () => {
  const fixture = makeFixture();
  await configure(fixture);
  writeFileSync(join(fixture.project, 'POSCAR'), 'TiN\n1\n3 0 0\n0 3 0\n0 0 20\nTi N\n1 1\nDirect\n0 0 0\n0 0 2\n', 'utf8');
  const preview = await builder.execute({
    projectRoot: fixture.project,
    tasks: [{ dir: 'missing', poscarSrc: 'POSCAR', incarSrc: 'INCAR', kpointsSrc: 'KPOINTS', sdPolicy: 'keep' }],
    potcarRecipe: {},
  }, {});
  assert.match(preview.results[0].errors.join(''), /缺少势文件/);
  assert.match(preview.results[0].warnings.join(''), /不会自动混用/);
  assert.equal(existsSync(join(fixture.project, 'missing')), false);
});

test('a library file changed after the preview invalidates confirmation', async () => {
  const fixture = makeFixture();
  await configure(fixture);
  const task = { dir: 'changed', poscarSrc: 'POSCAR', incarSrc: 'INCAR', kpointsSrc: 'KPOINTS', sdPolicy: 'keep' };
  const preview = await builder.execute({ projectRoot: fixture.project, tasks: [task], potcarRecipe: {} }, {});
  assert.ok(preview.planId);
  assert.equal(preview.results[0].potcarPlan.targetState, 'absent');

  // Swap the O potential for another element after the user saw the preview.
  writeFileSync(join(fixture.library, 'O', 'POTCAR'), syntheticPotcar({ titel: 'N' }), 'utf8');
  const confirmed = await callRoute(match, '/plugins/dsh-vaspflow/build-inputs/confirm', 'POST', {
    planId: preview.planId, revision: preview.revision, selectedIndices: [0],
  });
  assert.equal(confirmed.status, 409, JSON.stringify(confirmed.body));
  assert.match(confirmed.body.error, /构建来源在预览后已变化/);
  assert.equal(existsSync(join(fixture.project, 'changed', 'POTCAR')), false, 'nothing is written from a stale preview');
});

test('auto-assembly only fills a task that has no POTCAR source at all', async () => {
  const fixture = makeFixture({ autoAssemble: true });
  await configure({ ...fixture });
  const auto = await builder.execute({
    projectRoot: fixture.project,
    tasks: [{ dir: 'auto', poscarSrc: 'POSCAR', incarSrc: 'INCAR', kpointsSrc: 'KPOINTS', sdPolicy: 'keep' }],
  }, {});
  assert.equal(auto.results[0].errors.length, 0, auto.results[0].errors.join('；'));
  assert.equal(auto.results[0].potcar, 'OK (组装)');
  assert.deepEqual(auto.results[0].potcarPlan.segments.map((segment) => segment.title ?? segment.titel), ['Ti', 'O']);

  // With auto-assembly off, the same task is only warned about, exactly as before.
  await configure({ ...fixture }, { autoAssemble: false });
  const manual = await builder.execute({
    projectRoot: fixture.project,
    tasks: [{ dir: 'manual', poscarSrc: 'POSCAR', incarSrc: 'INCAR', kpointsSrc: 'KPOINTS', sdPolicy: 'keep' }],
  }, {});
  assert.equal(manual.results[0].potcar, 'N/A');
  assert.match(manual.results[0].warnings.join(''), /未提供 POTCAR/);
});

test('one batch mixes a copied template POTCAR with an assembled one', async () => {
  // 第四段完成门槛: 模板复制与自动组装在同一批里各自成立。
  const fixture = makeFixture();
  await configure(fixture);
  const template = join(fixture.project, 'template');
  mkdirSync(template, { recursive: true });
  writeFileSync(join(template, 'INCAR'), 'SYSTEM = copied\nIBRION = 2\nNSW = 5\n', 'utf8');
  const templatePotcar = syntheticPotcar({ titel: 'Ti' }) + syntheticPotcar({ titel: 'O', zval: 6, enmax: 400 });
  writeFileSync(join(template, 'POTCAR'), templatePotcar, 'utf8');

  const preview = await builder.execute({
    projectRoot: fixture.project,
    tasks: [
      { dir: 'copied', template: 'template', poscarSrc: 'POSCAR', kpointsSrc: 'KPOINTS', sdPolicy: 'keep' },
      { dir: 'assembled', poscarSrc: 'POSCAR', incarSrc: 'INCAR', kpointsSrc: 'KPOINTS', sdPolicy: 'keep', potcarRecipe: {} },
    ],
  }, {});
  assert.equal(preview.error, '', preview.error);
  const [copied, assembled] = preview.results;
  assert.equal(copied.potcar, 'OK', 'the template POTCAR is copied and matched against the POSCAR');
  assert.equal(copied.potcarPlan, undefined, 'a copied file is not an assembly');
  assert.equal(assembled.potcar, 'OK (组装)');
  assert.equal(assembled.potcarPlan.segments.length, 2);

  const confirmed = await callRoute(match, '/plugins/dsh-vaspflow/build-inputs/confirm', 'POST', {
    planId: preview.planId, revision: preview.revision, selectedIndices: [0, 1],
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.wroteCount, 2);
  assert.ok(readFileSync(join(fixture.project, 'copied', 'POTCAR')).equals(Buffer.from(templatePotcar, 'utf8')), 'the copied task keeps the template bytes');
  assert.ok(readFileSync(join(fixture.project, 'assembled', 'POTCAR')).equals(Buffer.concat([
    readFileSync(join(fixture.library, 'Ti', 'POTCAR')),
    readFileSync(join(fixture.library, 'O', 'POTCAR')),
  ])), 'the assembled task is the concatenation, in the same batch');
});

test('confirming an assembled plan twice is idempotent and leaves no temporary file', async () => {
  const fixture = makeFixture();
  await configure(fixture);
  const preview = await builder.execute({
    projectRoot: fixture.project,
    tasks: [{ dir: 'twice', poscarSrc: 'POSCAR', incarSrc: 'INCAR', kpointsSrc: 'KPOINTS', sdPolicy: 'keep' }],
    potcarRecipe: {},
  }, {});
  const select = { planId: preview.planId, revision: preview.revision, selectedIndices: [0] };
  const first = await callRoute(match, '/plugins/dsh-vaspflow/build-inputs/confirm', 'POST', select);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const written = readFileSync(join(fixture.project, 'twice', 'POTCAR'));
  const second = await callRoute(match, '/plugins/dsh-vaspflow/build-inputs/confirm', 'POST', select);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual(second.body, first.body, 'a repeated confirmation returns the same result');
  assert.ok(readFileSync(join(fixture.project, 'twice', 'POTCAR')).equals(written), 'the assembled POTCAR is byte-identical after the retry');
  assert.deepEqual(
    readdirSync(join(fixture.project, 'twice')).filter((name) => name.startsWith('.POTCAR') && name.endsWith('.tmp')),
    [],
    'the atomic writer leaves no temporary file behind',
  );
});

test('a POSCAR whose species order changed after the preview is not written', async () => {
  // 第四段完成门槛: POSCAR 变化触发重新预览，而不是写入另一份数据。
  const fixture = makeFixture();
  await configure(fixture);
  const preview = await builder.execute({
    projectRoot: fixture.project,
    tasks: [{ dir: 'reordered', poscarSrc: 'POSCAR', incarSrc: 'INCAR', kpointsSrc: 'KPOINTS', sdPolicy: 'keep' }],
    potcarRecipe: {},
  }, {});
  assert.deepEqual(preview.results[0].potcarPlan.segments.map((segment) => segment.element), ['Ti', 'O']);

  // Same file, same path, reversed species groups: only the content changed.
  writeFileSync(join(fixture.project, 'POSCAR'), 'OTi\n1\n3 0 0\n0 3 0\n0 0 20\nO Ti\n1 1\nDirect\n0 0 0\n0 0 2\n', 'utf8');
  const confirmed = await callRoute(match, '/plugins/dsh-vaspflow/build-inputs/confirm', 'POST', {
    planId: preview.planId, revision: preview.revision, selectedIndices: [0],
  });
  assert.equal(confirmed.status, 409, JSON.stringify(confirmed.body));
  assert.match(confirmed.body.error, /构建来源在预览后已变化/);
  assert.equal(existsSync(join(fixture.project, 'reordered')), false, 'nothing is written from a stale preview');
});
