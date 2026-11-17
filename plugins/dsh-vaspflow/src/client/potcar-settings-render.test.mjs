/**
 * The POTCAR settings dialog renders and saves (施工清单 P1).
 *
 * Renders the real component with react-test-renderer and a minimal stand-in for
 * Ant Design's DOM transport, so the dialog's own logic — loading the library,
 * showing the indexed sets, registering them and posting the patch — runs under
 * Node. `fetch` is mocked: no test touches a real library or the host.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { create, act } from 'react-test-renderer';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Only the DOM/portal transport is replaced; every component keeps its props.
const antd = `
const React = require('react');
const render = (props) => props.children;
exports.Modal = (props) => props.open ? React.createElement('div', { className: 'modal' },
  React.createElement('div', { className: 'modal-title' }, props.title),
  props.children,
  React.createElement('div', { className: 'modal-footer' }, props.footer)) : null;
exports.Alert = (props) => React.createElement('div', { role: 'alert' }, props.message);
exports.Empty = (props) => React.createElement('div', { className: 'empty' }, props.description, props.children);
exports.Input = (props) => React.createElement('input', {
  value: props.value ?? '', placeholder: props.placeholder, id: props.id, 'aria-label': props['aria-label'],
  onChange: (event) => props.onChange?.(event), onKeyDown: (event) => { if (event.key === 'Enter') props.onPressEnter?.(event); },
});
exports.Button = (props) => React.createElement('button', { onClick: props.onClick, disabled: props.disabled }, props.children);
exports.Select = (props) => React.createElement('select', {
  value: props.value ?? '', 'aria-label': props['aria-label'],
  onChange: (event) => props.onChange?.(event.target.value === '' ? undefined : event.target.value),
}, (props.options ?? []).map((option) => React.createElement('option', { key: option.value, value: option.value }, option.label)));
exports.Switch = (props) => React.createElement('input', { type: 'checkbox', checked: !!props.checked, onChange: (event) => props.onChange?.(event.target.checked) });
exports.Radio = (props) => React.createElement('label', null, React.createElement('input', { type: 'radio', checked: !!props.checked, onChange: () => props.onChange?.() }), props.children);
exports.Dropdown = (props) => React.createElement('div', {
  className: 'dropdown', 'data-disabled': props.disabled ? '' : undefined,
  'data-items': JSON.stringify((props.menu?.items ?? []).map((item) => item.key ?? 'divider')),
}, props.children);
exports.Tag = render;
exports.Typography = { Text: (props) => React.createElement('span', null, props.children) };
`;
const icons = `
const React = require('react');
exports.ReloadOutlined = () => React.createElement('i', null, 'reload');
exports.SettingOutlined = () => React.createElement('i', null, 'gear');
`;
const bundle = await build({
  stdin: { contents: "export { PotcarSettingsDialog } from './PotcarSettings';", resolveDir: fileURLToPath(new URL('.', import.meta.url)), loader: 'tsx' },
  bundle: true, platform: 'node', format: 'cjs', write: false, jsx: 'automatic', logLevel: 'silent',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  plugins: [{
    name: 'potcar-settings-dom-transport',
    setup(builder) {
      builder.onResolve({ filter: /^antd$/ }, () => ({ path: 'antd', namespace: 'test-ui' }));
      builder.onResolve({ filter: /^@ant-design\/icons$/ }, () => ({ path: 'icons', namespace: 'test-ui' }));
      builder.onLoad({ filter: /.*/, namespace: 'test-ui' }, ({ path }) => ({ contents: path === 'antd' ? antd : icons, loader: 'js' }));
    },
  }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { PotcarSettingsDialog } = module.exports;

/** The indexed library the host would report for a configured root. */
function libraryView() {
  return {
    settings: {
      libraryId: 'local',
      root: 'D:/pot/potpaw',
      collections: [{ id: 'potpaw_PBE.54', name: 'potpaw_PBE.54', version: '5.4' }],
      defaultCollectionId: 'potpaw_PBE.54',
      variants: { Ti: 'pv' },
      autoAssemble: false,
    },
    library: {
      collections: [{
        id: 'potpaw_PBE.54',
        name: 'potpaw_PBE.54',
        path: 'D:/pot/potpaw/potpaw_PBE.54',
        functional: 'PAW_PBE',
        functionalOutliers: [{ element: 'Ru', folder: 'Ru_sv', functional: 'PAW_GGA', majority: 'PAW_PBE' }],
        elementCount: 2,
        errors: [],
        mismatches: [],
        legacy: ['Ac'],
        collisions: [{ element: 'Ti', variant: 'pv', key: 'Ti_pv', date: '06Sep2000' }],
        elements: {
          Ti: [
            { key: '', variant: '', titel: 'Ti', date: '06Sep2000', functional: 'PAW_PBE', folder: 'Ti', collides: false, zval: 12, enmax: 274.729, compressed: false },
            { key: 'pv', variant: 'pv', titel: 'Ti_pv', date: '06Sep2000', functional: 'PAW_PBE', folder: 'Ti_pv', collides: false, zval: 10, enmax: 274.729, compressed: false },
          ],
          O: [{ key: '', variant: '', titel: 'O', date: '08Apr2002', functional: 'PAW_PBE', folder: 'O', collides: false, zval: 6, enmax: 400, compressed: true }],
        },
      }],
      errors: [],
    },
    scanErrors: [],
    scannedAt: Date.now(),
    settingsFile: 'D:/dsh-home/vaspflow/potcar-settings.json',
  };
}

/** Record every request and answer with the view or the posted patch. */
function mockFetch(t) {
  const calls = [];
  const view = libraryView();
  const fetchMock = async (url, init) => {
    calls.push({ url: String(url), init });
    if (init?.method === 'POST') {
      const patch = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ ...view, settings: { ...view.settings, ...patch } }) };
    }
    return { ok: true, status: 200, json: async () => view };
  };
  t.mock.method(globalThis, 'fetch', fetchMock);
  return calls;
}

const textOf = (renderer) => JSON.stringify(renderer.toJSON());
const buttonByText = (renderer, label) => renderer.root
  .findAll((node) => node.type === 'button')
  .find((node) => node.children.join('') === label);

test('the dialog loads the configured library and shows sets, versions and variants', async (t) => {
  const calls = mockFetch(t);
  let renderer;
  await act(async () => { renderer = create(React.createElement(PotcarSettingsDialog, { open: true, onClose() {} })); });

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/potcar\/library$/);
  assert.equal(calls[0].init?.method, undefined, 'opening reads the library, it never posts');

  const text = textOf(renderer);
  assert.match(text, /POTCAR 势库设置/);
  assert.match(text, /potpaw_PBE\.54/);
  assert.match(text, /PAW_PBE/, 'the set functional is shown');
  assert.match(text, /设置保存在 /);
  assert.match(text, /D:\/dsh-home\/vaspflow\/potcar-settings\.json/, 'the dialog names where the settings live');

  const inputs = renderer.root.findAllByType('input');
  assert.equal(inputs[0].props.value, 'D:/pot/potpaw', 'the saved root is prefilled');
  assert.ok(inputs.some((node) => node.props.value === '5.4'), 'the declared version is prefilled, not guessed');
  assert.ok(inputs.some((node) => node.props['aria-label'] === 'potpaw_PBE.54 的版本标签' && node.props.value === '5.4'), 'the version is editable next to its set');

  // The variant chooser is a periodic table: one tile per element, the current
  // variant under the symbol, and a dropdown holding every candidate.
  const cells = renderer.root.findAll((node) => node.props.className === 'vfp-pt-cell');
  assert.equal(cells.length, 118, 'the whole periodic table is drawn');
  const ti = cells.find((node) => node.findByType('b').children.join('') === 'Ti');
  assert.equal(ti.findByType('span').children.join(''), 'pv', 'the chosen variant is shown under the symbol');
  assert.equal(ti.props['aria-label'], 'Ti：pv');
  assert.equal(ti.props['data-decided'], '', 'a decided element is marked');

  const o = cells.find((node) => node.findByType('b').children.join('') === 'O');
  assert.equal(o.findByType('span').children.join(''), '默认', 'a single bare potential shows as 默认');

  const fe = cells.find((node) => node.findByType('b').children.join('') === 'Fe');
  assert.equal(fe.findByType('span').children.join(''), '—', 'an element the set lacks says so');
  assert.equal(fe.props['data-available'], undefined);
  assert.match(fe.props.title, /该集合中没有/);

  // The dropdown lists the candidates and offers to withdraw the decision.
  const tiMenu = renderer.root.findAll((node) => node.props.className === 'dropdown')
    .find((node) => JSON.stringify(node.props['data-items']).includes('variant:pv'));
  assert.ok(tiMenu, 'Ti has a menu with its variants');
  assert.deepEqual(JSON.parse(tiMenu.props['data-items']), ['variant:', 'variant:pv', 'divider', 'clear'], 'both candidates plus a way back to the default');
  const feMenu = renderer.root.findAll((node) => node.props.className === 'dropdown')
    .find((node) => node.props['data-disabled'] === '' && node.children[0]?.props?.['aria-label'] === 'Fe：该集合中没有');
  assert.ok(feMenu, 'an unavailable element has a disabled menu');

  await act(async () => renderer.unmount());
});

test('saving registers the indexed sets and posts the confirmed rules', async (t) => {
  const calls = mockFetch(t);
  let saved = null;
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(PotcarSettingsDialog, { open: true, onClose() {}, onSaved: (view) => { saved = view; } }));
  });
  await act(async () => { await buttonByText(renderer, '保存设置').props.onClick(); });

  const post = calls.find((call) => call.init?.method === 'POST' && /\/potcar\/settings$/.test(call.url));
  assert.ok(post, 'saving posts the settings');
  const patch = JSON.parse(post.init.body);
  assert.equal(patch.root, 'D:/pot/potpaw');
  assert.deepEqual(patch.collections, [{ id: 'potpaw_PBE.54', name: 'potpaw_PBE.54', version: '5.4' }]);
  assert.equal(patch.defaultCollectionId, 'potpaw_PBE.54');
  assert.deepEqual(patch.variants, { Ti: 'pv' }, 'the decision is posted as stored, nothing invented');
  assert.equal(patch.autoAssemble, false);
  assert.ok(saved, 'the panel is told the settings were saved');
  assert.match(textOf(renderer), /设置已保存/);
  await act(async () => renderer.unmount());
});

test('an unconfigured library explains what to do instead of rendering an empty shell', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      settings: { libraryId: '', root: '', collections: [], defaultCollectionId: '', variants: {}, autoAssemble: false },
      library: { collections: [], errors: [] },
      scanErrors: ['未配置势库根目录：请先在面板的 POTCAR 设置中选择本地势库'],
      scannedAt: 0,
    }),
  }));
  let renderer;
  await act(async () => { renderer = create(React.createElement(PotcarSettingsDialog, { open: true, onClose() {} })); });
  const text = textOf(renderer);
  assert.match(text, /还没有配置势库/);
  assert.equal(buttonByText(renderer, '保存设置').props.disabled, true, 'nothing to save without a root');
  await act(async () => renderer.unmount());
});

test('a rejected settings save is shown, not swallowed', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init?.method === 'POST') return { ok: false, status: 400, json: async () => ({ error: '无效的势库设置请求' }) };
    return { ok: true, status: 200, json: async () => libraryView() };
  });
  let renderer;
  await act(async () => { renderer = create(React.createElement(PotcarSettingsDialog, { open: true, onClose() {} })); });
  await act(async () => { await buttonByText(renderer, '保存设置').props.onClick(); });
  assert.equal(renderer.root.findAll((node) => node.props.role === 'alert').length, 1);
  assert.match(textOf(renderer), /无效的势库设置请求/);
  await act(async () => renderer.unmount());
});
